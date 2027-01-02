//! Nexus Stream Transport: lightweight localhost HTTP/1.1 Range Cache proxy.
//!
//! Serves `libmpv` from `127.0.0.1:<ephemeral_port>/stream/<id>` with a shared
//! 1 MiB generation-isolated chunk LRU cache, single-flight chunk deduplication,
//! low-priority background prefetching for next-episode instant start, hot
//! upstream URL swapping for route failover, and cross-origin redirect
//! credential stripping.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use nsh_core::prelude::*;
use serde_json::json;

const CHUNK_SIZE: u64 = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_CACHE_BYTES: usize = 96 * 1024 * 1024; // 96 MiB
const MAX_PREFETCH_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB safety cap
const MAX_REDIRECT_HOPS: usize = 5;

#[derive(Clone, Debug)]
struct StreamUpstream {
    url: String,
    headers: Vec<(String, String)>,
    generation: u64,
    #[allow(dead_code)]
    file_identity: String,
    range_supported: bool,
    total_size: Option<u64>,
    content_type: String,
    last_status: Option<u16>,
    prefetch_cancel: Arc<AtomicBool>,
    prefetching: Arc<AtomicBool>,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct ChunkKey {
    stream_id: String,
    generation: u64,
    chunk_index: u64,
}

#[derive(Clone, Debug)]
struct FetchedChunk {
    data: Arc<Vec<u8>>,
    total_size: Option<u64>,
    #[allow(dead_code)]
    content_type: String,
    #[allow(dead_code)]
    generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum UpstreamFetchError {
    StreamNotFound,
    StaleGeneration,
    Network(String),
    UnexpectedFullResponse {
        status: u16,
    },
    InvalidPartialResponse(String),
    RangeNotSatisfiable {
        reported_total: Option<u64>,
        eof: bool,
        size_changed: bool,
    },
    UpstreamStatus(u16),
    RedirectError(String),
}

type ChunkFetchResult = Result<FetchedChunk, UpstreamFetchError>;

struct InFlightSlot {
    result: Mutex<Option<ChunkFetchResult>>,
    condvar: Condvar,
}

impl InFlightSlot {
    fn new() -> Self {
        Self {
            result: Mutex::new(None),
            condvar: Condvar::new(),
        }
    }

    fn complete(&self, outcome: ChunkFetchResult) {
        if let Ok(mut guard) = self.result.lock() {
            *guard = Some(outcome);
            self.condvar.notify_all();
        }
    }

    fn wait(&self) -> ChunkFetchResult {
        let Ok(mut guard) = self.result.lock() else {
            return Err(UpstreamFetchError::Network(
                "in-flight lock poisoned".into(),
            ));
        };
        while guard.is_none() {
            guard = match self.condvar.wait(guard) {
                Ok(g) => g,
                Err(_) => {
                    return Err(UpstreamFetchError::Network(
                        "in-flight condvar poisoned".into(),
                    ));
                }
            };
        }
        guard
            .clone()
            .unwrap_or_else(|| Err(UpstreamFetchError::Network("empty in-flight result".into())))
    }
}

struct InFlightGuard<'a> {
    state: &'a TransportState,
    key: ChunkKey,
    slot: Arc<InFlightSlot>,
    completed: bool,
}

impl<'a> InFlightGuard<'a> {
    fn finish(mut self, outcome: ChunkFetchResult) -> ChunkFetchResult {
        if let Ok(mut map) = self.state.inflight.lock() {
            map.remove(&self.key);
        }
        self.slot.complete(outcome.clone());
        self.completed = true;
        outcome
    }
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            if let Ok(mut map) = self.state.inflight.lock() {
                map.remove(&self.key);
            }
            self.slot.complete(Err(UpstreamFetchError::Network(
                "in-flight fetch aborted".into(),
            )));
        }
    }
}

struct ChunkCache {
    chunks: HashMap<ChunkKey, Arc<Vec<u8>>>,
    order: VecDeque<ChunkKey>,
    total_bytes: usize,
    max_bytes: usize,
}

impl ChunkCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            chunks: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_bytes,
        }
    }

    fn get(&mut self, key: &ChunkKey) -> Option<Arc<Vec<u8>>> {
        let val = self.chunks.get(key).cloned()?;
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.clone());
        Some(val)
    }

    fn insert(&mut self, key: ChunkKey, data: Arc<Vec<u8>>) {
        let len = data.len();
        if len == 0 || len > self.max_bytes {
            return;
        }
        if let Some(old) = self.chunks.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.total_bytes + len > self.max_bytes {
            let Some(evict_key) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.chunks.remove(&evict_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            }
        }
        self.total_bytes += len;
        self.order.push_back(key.clone());
        self.chunks.insert(key, data);
    }

    fn remove_stream(&mut self, stream_id: &str) {
        self.order.retain(|k| k.stream_id != stream_id);
        let removed: Vec<ChunkKey> = self
            .chunks
            .keys()
            .filter(|k| k.stream_id == stream_id)
            .cloned()
            .collect();
        for key in removed {
            if let Some(val) = self.chunks.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(val.len());
            }
        }
    }

    fn cached_bytes_for(&self, stream_id: &str, generation: Option<u64>) -> u64 {
        self.chunks
            .iter()
            .filter(|(k, _)| {
                k.stream_id == stream_id && generation.is_none_or(|g| k.generation == g)
            })
            .map(|(_, v)| v.len() as u64)
            .sum()
    }
}

struct TransportState {
    port: Mutex<Option<u16>>,
    streams: Mutex<HashMap<String, StreamUpstream>>,
    cache: Mutex<ChunkCache>,
    inflight: Mutex<HashMap<ChunkKey, Arc<InFlightSlot>>>,
    agent: ureq::Agent,
    active_requests: AtomicU64,
    next_generation: AtomicU64,
}

impl TransportState {
    fn new() -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_recv_response(Some(Duration::from_secs(20)))
            .max_redirects(0)
            .http_status_as_error(false)
            .build();
        Self {
            port: Mutex::new(None),
            streams: Mutex::new(HashMap::new()),
            cache: Mutex::new(ChunkCache::new(DEFAULT_MAX_CACHE_BYTES)),
            inflight: Mutex::new(HashMap::new()),
            agent: ureq::Agent::new_with_config(config),
            active_requests: AtomicU64::new(0),
            next_generation: AtomicU64::new(1),
        }
    }

    fn allocate_generation(&self) -> u64 {
        self.next_generation.fetch_add(1, Ordering::AcqRel)
    }

    /// Resets a stream entry's generation, cancels prefetch, clears `total_size`,
    /// and evicts all cached chunks for `stream_id`. Caller MUST hold `streams` lock.
    fn bump_stream_generation_locked(&self, stream_id: &str, entry: &mut StreamUpstream) -> u64 {
        entry.prefetch_cancel.store(true, Ordering::Release);
        entry.prefetch_cancel = Arc::new(AtomicBool::new(false));
        entry.prefetching = Arc::new(AtomicBool::new(false));
        entry.generation = self.allocate_generation();
        entry.total_size = None;
        entry.range_supported = true;
        if let Ok(mut cache) = self.cache.lock() {
            cache.remove_stream(stream_id);
        }
        entry.generation
    }
}

static TRANSPORT: LazyLock<Arc<TransportState>> = LazyLock::new(|| Arc::new(TransportState::new()));

/// Shared localhost HTTP/1.1 Range Cache transport for next-episode preload & failover.
#[module]
pub struct StreamTransport;

#[module]
impl StreamTransport {
    /// Starts the localhost Range Cache server (idempotent) and returns its bound port (0 on error).
    pub fn start() -> u16 {
        ensure_server_started(&TRANSPORT).unwrap_or(0)
    }

    /// Registers a remote stream and returns its localhost URL `http://127.0.0.1:<port>/stream/<id>`.
    pub fn register_stream(id: String, url: String, headers_json: String) -> String {
        let clean_id = sanitize_stream_id(&id);
        let clean_url = url.trim().to_owned();
        if clean_id.is_empty()
            || !(clean_url.starts_with("http://") || clean_url.starts_with("https://"))
        {
            return String::new();
        }
        let Some(port) = ensure_server_started(&TRANSPORT) else {
            return String::new();
        };
        let headers = parse_headers_json(&headers_json);
        let generation = TRANSPORT.allocate_generation();
        if let Ok(mut guard) = TRANSPORT.streams.lock() {
            if let Some(prev) = guard.get(&clean_id) {
                prev.prefetch_cancel.store(true, Ordering::Release);
            }
            guard.insert(
                clean_id.clone(),
                StreamUpstream {
                    url: clean_url,
                    headers,
                    generation,
                    file_identity: clean_id.clone(),
                    range_supported: true,
                    total_size: None,
                    content_type: "application/octet-stream".to_owned(),
                    last_status: None,
                    prefetch_cancel: Arc::new(AtomicBool::new(false)),
                    prefetching: Arc::new(AtomicBool::new(false)),
                },
            );
            if let Ok(mut cache) = TRANSPORT.cache.lock() {
                cache.remove_stream(&clean_id);
            }
        }
        format!("http://127.0.0.1:{port}/stream/{clean_id}")
    }

    /// Updates an existing stream's upstream URL and headers (e.g. during route failover).
    /// When the URL changes, resets generation and evicts cached chunks by default.
    pub fn update_upstream(id: String, url: String, headers_json: String) -> bool {
        Self::update_upstream_with_reset(id, url, headers_json, false) > 0
    }

    /// Updates an existing stream's upstream URL and headers, returning the active generation
    /// (or 0 on failure). When `preserve_cache` is false and the upstream URL changes,
    /// increments `generation`, cancels active prefetch, clears `total_size`, and evicts
    /// cached chunks for `stream_id`.
    pub fn update_upstream_with_reset(
        id: String,
        url: String,
        headers_json: String,
        preserve_cache: bool,
    ) -> u64 {
        let clean_id = sanitize_stream_id(&id);
        let clean_url = url.trim().to_owned();
        if clean_id.is_empty()
            || !(clean_url.starts_with("http://") || clean_url.starts_with("https://"))
        {
            return 0;
        }
        let headers = parse_headers_json(&headers_json);
        let Ok(mut guard) = TRANSPORT.streams.lock() else {
            return 0;
        };
        let Some(entry) = guard.get_mut(&clean_id) else {
            return 0;
        };
        let url_changed = entry.url != clean_url;
        entry.url = clean_url;
        entry.headers = headers;
        if url_changed && !preserve_cache {
            entry.last_status = None;
            TRANSPORT.bump_stream_generation_locked(&clean_id, entry)
        } else {
            entry.generation
        }
    }

    /// Starts low-priority background prefetching of the first `max_bytes` into the shared LRU cache.
    pub fn prefetch(id: String, max_bytes: u64) -> bool {
        let clean_id = sanitize_stream_id(&id);
        let clamped_bytes = max_bytes.clamp(CHUNK_SIZE, MAX_PREFETCH_BYTES);
        let (generation, cancel, prefetching) = {
            let Ok(guard) = TRANSPORT.streams.lock() else {
                return false;
            };
            let Some(entry) = guard.get(&clean_id) else {
                return false;
            };
            if entry.prefetching.swap(true, Ordering::AcqRel) {
                return true; // already prefetching
            }
            entry.prefetch_cancel.store(false, Ordering::Release);
            (
                entry.generation,
                Arc::clone(&entry.prefetch_cancel),
                Arc::clone(&entry.prefetching),
            )
        };

        let state = Arc::clone(&TRANSPORT);
        let worker_id = clean_id.clone();
        let worker_prefetching = Arc::clone(&prefetching);
        let spawn_res = thread::Builder::new()
            .name(format!("nexus-prefetch-{clean_id}"))
            .spawn(move || {
                run_prefetch_worker(&state, &worker_id, generation, clamped_bytes, &cancel);
                worker_prefetching.store(false, Ordering::Release);
            });
        if spawn_res.is_err() {
            prefetching.store(false, Ordering::Release);
            return false;
        }
        true
    }

    /// Cancels an active background prefetch for `id`.
    pub fn cancel_prefetch(id: String) -> bool {
        let clean_id = sanitize_stream_id(&id);
        let Ok(guard) = TRANSPORT.streams.lock() else {
            return false;
        };
        if let Some(entry) = guard.get(&clean_id) {
            entry.prefetch_cancel.store(true, Ordering::Release);
            return true;
        }
        false
    }

    /// Unregisters a stream and evicts its cached chunks across all generations.
    pub fn unregister_stream(id: String) -> bool {
        let clean_id = sanitize_stream_id(&id);
        if let Ok(mut guard) = TRANSPORT.streams.lock() {
            if let Some(entry) = guard.remove(&clean_id) {
                entry.prefetch_cancel.store(true, Ordering::Release);
            }
            if let Ok(mut cache) = TRANSPORT.cache.lock() {
                cache.remove_stream(&clean_id);
            }
        }
        true
    }

    /// Returns JSON stats for `id`:
    /// `{"cachedBytes":..., "prefetching":..., "totalSize":..., "generation":..., "lastStatus":..., "rangeSupported":...}`.
    pub fn stream_stats(id: String) -> String {
        let clean_id = sanitize_stream_id(&id);
        let (prefetching, total_size, generation, last_status, range_supported, cached_bytes) =
            if let Ok(streams) = TRANSPORT.streams.lock() {
                let info = streams.get(&clean_id).map(|e| {
                    (
                        e.prefetching.load(Ordering::Acquire),
                        e.total_size,
                        Some(e.generation),
                        e.last_status,
                        e.range_supported,
                    )
                });
                let gen_opt = info.as_ref().and_then(|i| i.2);
                let cached = TRANSPORT
                    .cache
                    .lock()
                    .map(|c| c.cached_bytes_for(&clean_id, gen_opt))
                    .unwrap_or(0);
                match info {
                    Some((pf, ts, g, ls, rs)) => (pf, ts, g, ls, rs, cached),
                    None => (false, None, None, None, false, cached),
                }
            } else {
                (false, None, None, None, false, 0)
            };
        json!({
            "cachedBytes": cached_bytes,
            "prefetching": prefetching,
            "totalSize": total_size,
            "generation": generation,
            "lastStatus": last_status,
            "rangeSupported": range_supported,
        })
        .to_string()
    }
}

fn sanitize_stream_id(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect()
}

fn parse_headers_json(raw: &str) -> Vec<(String, String)> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    map.into_iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_owned())))
        .collect()
}

fn ensure_server_started(state: &Arc<TransportState>) -> Option<u16> {
    let mut port_guard = state.port.lock().ok()?;
    if let Some(port) = *port_guard {
        return Some(port);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    let worker_state = Arc::clone(state);
    thread::Builder::new()
        .name("nexus-stream-transport".into())
        .spawn(move || {
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else {
                    continue;
                };
                let conn_state = Arc::clone(&worker_state);
                let _ = thread::Builder::new()
                    .name("nexus-stream-conn".into())
                    .spawn(move || handle_client(conn_state, stream));
            }
        })
        .ok()?;
    *port_guard = Some(port);
    Some(port)
}

fn parse_range_header(raw: &str) -> Option<(u64, Option<u64>)> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = if end_str.trim().is_empty() {
        None
    } else {
        Some(end_str.trim().parse::<u64>().ok()?)
    };
    Some((start, end))
}

/// Parses `Content-Range: bytes <start>-<end>/<total|*>` into `(start, end, Option<total>)`.
fn parse_content_range_full(header: &str) -> Option<(u64, u64, Option<u64>)> {
    let trimmed = header.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..5].eq_ignore_ascii_case("bytes") {
        let after = &trimmed[5..];
        if !after.starts_with(char::is_whitespace) {
            return None;
        }
        after.trim_start()
    } else {
        return None;
    };
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total_str = total_part.trim();
    let total = if total_str == "*" {
        None
    } else {
        let t = total_str.parse::<u64>().ok()?;
        if end >= t {
            return None;
        }
        Some(t)
    };
    Some((start, end, total))
}

/// Parses `Content-Range: bytes */<total>` from a 416 response.
fn parse_content_range_unsatisfiable(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    let rest = if trimmed.len() >= 6 && trimmed[..5].eq_ignore_ascii_case("bytes") {
        let after = &trimmed[5..];
        if !after.starts_with(char::is_whitespace) {
            return None;
        }
        after.trim_start()
    } else {
        return None;
    };
    let (range_part, total_part) = rest.split_once('/')?;
    if range_part.trim() != "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

#[allow(dead_code)]
fn parse_content_range_total(header: &str) -> Option<u64> {
    parse_content_range_full(header)
        .and_then(|(_, _, total)| total)
        .or_else(|| parse_content_range_unsatisfiable(header))
}

fn is_sensitive_auth_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("authorization")
        || name.eq_ignore_ascii_case("x-emby-token")
        || name.eq_ignore_ascii_case("x-mediabrowser-token")
        || name.eq_ignore_ascii_case("x-emby-authorization")
        || name.eq_ignore_ascii_case("cookie")
}

fn parse_origin(url: &str) -> Option<(String, String, u16)> {
    let uri: ureq::http::Uri = url.parse().ok()?;
    let scheme = uri.scheme_str()?.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = uri.host()?.to_ascii_lowercase();
    let port = uri.port_u16().unwrap_or(match scheme.as_str() {
        "https" => 443,
        _ => 80,
    });
    Some((scheme, host, port))
}

fn is_same_origin(a: &str, b: &str) -> bool {
    match (parse_origin(a), parse_origin(b)) {
        (Some(oa), Some(ob)) => oa == ob,
        _ => false,
    }
}

fn resolve_redirect_url(base: &str, location: &str) -> Option<String> {
    let loc = location.trim();
    if loc.is_empty() {
        return None;
    }
    if loc.len() >= 7
        && (loc[..7].eq_ignore_ascii_case("http://")
            || (loc.len() >= 8 && loc[..8].eq_ignore_ascii_case("https://")))
    {
        return Some(loc.to_owned());
    }
    let base_uri: ureq::http::Uri = base.parse().ok()?;
    let scheme = base_uri.scheme_str()?;
    let authority = base_uri.authority()?.as_str();
    if loc.starts_with("//") {
        return Some(format!("{scheme}:{loc}"));
    }
    if loc.starts_with('/') {
        return Some(format!("{scheme}://{authority}{loc}"));
    }
    let base_path = base_uri.path();
    let dir = match base_path.rfind('/') {
        Some(idx) => &base_path[..=idx],
        None => "/",
    };
    Some(format!("{scheme}://{authority}{dir}{loc}"))
}

fn execute_range_get_with_redirects(
    agent: &ureq::Agent,
    initial_url: &str,
    initial_headers: &[(String, String)],
    range_value: &str,
) -> Result<ureq::http::Response<ureq::Body>, UpstreamFetchError> {
    let mut current_url = initial_url.to_owned();
    let mut current_headers = initial_headers.to_vec();

    for hop in 0..=MAX_REDIRECT_HOPS {
        let mut req = agent.get(&current_url).header("Range", range_value);
        for (k, v) in &current_headers {
            req = req.header(k, v);
        }

        let resp = req
            .call()
            .map_err(|e| UpstreamFetchError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == MAX_REDIRECT_HOPS {
                return Err(UpstreamFetchError::RedirectError(
                    "exceeded maximum redirect hops".into(),
                ));
            }
            let Some(location) = resp.headers().get("location").and_then(|v| v.to_str().ok())
            else {
                return Err(UpstreamFetchError::RedirectError(
                    "redirect missing Location header".into(),
                ));
            };
            let Some(next_url) = resolve_redirect_url(&current_url, location) else {
                return Err(UpstreamFetchError::RedirectError(format!(
                    "invalid redirect Location: {location}"
                )));
            };
            if parse_origin(&next_url).is_none() {
                return Err(UpstreamFetchError::RedirectError(format!(
                    "disallowed redirect target: {next_url}"
                )));
            }
            if !is_same_origin(&current_url, &next_url) {
                current_headers.retain(|(k, _)| !is_sensitive_auth_header(k));
            }
            current_url = next_url;
            continue;
        }
        return Ok(resp);
    }

    Err(UpstreamFetchError::RedirectError(
        "exceeded maximum redirect hops".into(),
    ))
}

fn lookup_cached_chunk(state: &TransportState, key: &ChunkKey) -> Option<FetchedChunk> {
    let data = state.cache.lock().ok()?.get(key)?;
    let (total_size, content_type) = state
        .streams
        .lock()
        .ok()
        .and_then(|s| {
            s.get(&key.stream_id)
                .filter(|e| e.generation == key.generation)
                .map(|e| (e.total_size, e.content_type.clone()))
        })
        .unwrap_or((None, "application/octet-stream".to_owned()));
    Some(FetchedChunk {
        data,
        total_size,
        content_type,
        generation: key.generation,
    })
}

/// Fetches a chunk with single-flight deduplication keyed by `(stream_id, generation, chunk_index)`.
fn get_or_fetch_chunk(
    state: &TransportState,
    stream_id: &str,
    generation: u64,
    chunk_index: u64,
) -> ChunkFetchResult {
    let key = ChunkKey {
        stream_id: stream_id.to_owned(),
        generation,
        chunk_index,
    };

    if let Some(hit) = lookup_cached_chunk(state, &key) {
        return Ok(hit);
    }

    let maybe_wait_slot = {
        let Ok(mut map) = state.inflight.lock() else {
            return Err(UpstreamFetchError::Network("in-flight map poisoned".into()));
        };
        if let Some(existing) = map.get(&key) {
            Err(Arc::clone(existing))
        } else {
            let slot = Arc::new(InFlightSlot::new());
            map.insert(key.clone(), Arc::clone(&slot));
            Ok(slot)
        }
    };

    let slot = match maybe_wait_slot {
        Ok(slot) => slot,
        Err(existing_slot) => return existing_slot.wait(),
    };

    let guard = InFlightGuard {
        state,
        key: key.clone(),
        slot,
        completed: false,
    };

    // Re-check cache in case a previous leader completed just before we inserted.
    if let Some(hit) = lookup_cached_chunk(state, &key) {
        return guard.finish(Ok(hit));
    }

    let outcome = fetch_upstream_chunk_network(state, stream_id, generation, chunk_index);
    guard.finish(outcome)
}

fn fetch_upstream_chunk_network(
    state: &TransportState,
    stream_id: &str,
    captured_generation: u64,
    chunk_index: u64,
) -> ChunkFetchResult {
    let upstream = {
        let Ok(streams) = state.streams.lock() else {
            return Err(UpstreamFetchError::Network("streams lock poisoned".into()));
        };
        let Some(entry) = streams.get(stream_id) else {
            return Err(UpstreamFetchError::StreamNotFound);
        };
        if entry.generation != captured_generation {
            return Err(UpstreamFetchError::StaleGeneration);
        }
        entry.clone()
    };

    let expected_start = chunk_index * CHUNK_SIZE;
    let expected_end = expected_start + CHUNK_SIZE - 1;
    let range_value = format!("bytes={expected_start}-{expected_end}");

    let mut resp = execute_range_get_with_redirects(
        &state.agent,
        &upstream.url,
        &upstream.headers,
        &range_value,
    )?;

    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let content_range_hdr = resp
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let content_length_hdr = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    match status {
        206 => {
            let Some(cr_str) = content_range_hdr.as_deref() else {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(
                    "206 missing Content-Range".into(),
                ));
            };
            let Some((resp_start, resp_end, resp_total)) = parse_content_range_full(cr_str) else {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(format!(
                    "206 invalid Content-Range: {cr_str}"
                )));
            };
            if resp_start != expected_start {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(format!(
                    "206 Content-Range start {resp_start} != expected {expected_start}"
                )));
            }
            let expected_len = resp_end - resp_start + 1;
            if expected_len > CHUNK_SIZE {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(format!(
                    "206 Content-Range length {expected_len} exceeds CHUNK_SIZE"
                )));
            }
            // Non-tail chunks must be full CHUNK_SIZE; shorter chunks must end at exact file EOF.
            if expected_len < CHUNK_SIZE && resp_total != Some(resp_end + 1) {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(format!(
                    "206 short chunk ({expected_len} bytes) does not match tail boundary"
                )));
            }

            let mut buf = Vec::with_capacity(expected_len as usize);
            resp.body_mut()
                .as_reader()
                .take(CHUNK_SIZE + 1)
                .read_to_end(&mut buf)
                .map_err(|e| UpstreamFetchError::Network(e.to_string()))?;

            if buf.len() as u64 != expected_len {
                record_last_status(state, stream_id, captured_generation, status);
                return Err(UpstreamFetchError::InvalidPartialResponse(format!(
                    "206 body length {} != Content-Range length {expected_len}",
                    buf.len()
                )));
            }

            commit_chunk_if_current(
                state,
                stream_id,
                captured_generation,
                chunk_index,
                buf,
                resp_total,
                content_type,
                status,
                true,
            )
        }
        200 => {
            if chunk_index > 0 {
                if let Ok(mut streams) = state.streams.lock()
                    && let Some(entry) = streams.get_mut(stream_id)
                    && entry.generation == captured_generation
                {
                    entry.last_status = Some(200);
                    entry.range_supported = false;
                }
                return Err(UpstreamFetchError::UnexpectedFullResponse { status: 200 });
            }

            // chunk_index == 0: only cache if response fits within CHUNK_SIZE (whole small file)
            // or if reading chunk 0 safely with total_size known from Content-Length.
            let mut buf = Vec::with_capacity(CHUNK_SIZE as usize);
            resp.body_mut()
                .as_reader()
                .take(CHUNK_SIZE + 1)
                .read_to_end(&mut buf)
                .map_err(|e| UpstreamFetchError::Network(e.to_string()))?;

            let fits_in_single_chunk = (buf.len() as u64) <= CHUNK_SIZE
                && content_length_hdr.is_none_or(|cl| cl == buf.len() as u64);

            if fits_in_single_chunk {
                let total = content_length_hdr.or(Some(buf.len() as u64));
                if buf.is_empty() {
                    if let Ok(mut streams) = state.streams.lock()
                        && let Some(entry) = streams.get_mut(stream_id)
                        && entry.generation == captured_generation
                    {
                        entry.last_status = Some(200);
                        entry.total_size = Some(0);
                        entry.content_type = content_type.clone();
                    }
                    return Ok(FetchedChunk {
                        data: Arc::new(buf),
                        total_size: Some(0),
                        content_type,
                        generation: captured_generation,
                    });
                }
                commit_chunk_if_current(
                    state,
                    stream_id,
                    captured_generation,
                    0,
                    buf,
                    total,
                    content_type,
                    status,
                    true,
                )
            } else if let Some(cl) = content_length_hdr
                && cl > CHUNK_SIZE
                && (buf.len() as u64) >= CHUNK_SIZE
            {
                // Upstream returned full file for Range 0..CHUNK_SIZE-1, but Content-Length is known
                // so bytes 0..CHUNK_SIZE are genuinely chunk 0. Mark range_supported = false.
                buf.truncate(CHUNK_SIZE as usize);
                commit_chunk_if_current(
                    state,
                    stream_id,
                    captured_generation,
                    0,
                    buf,
                    Some(cl),
                    content_type,
                    status,
                    false,
                )
            } else {
                if let Ok(mut streams) = state.streams.lock()
                    && let Some(entry) = streams.get_mut(stream_id)
                    && entry.generation == captured_generation
                {
                    entry.last_status = Some(200);
                    entry.range_supported = false;
                }
                Err(UpstreamFetchError::UnexpectedFullResponse { status: 200 })
            }
        }
        416 => {
            let reported_total = content_range_hdr
                .as_deref()
                .and_then(parse_content_range_unsatisfiable);

            let mut size_changed = false;
            let mut known_total = reported_total;

            if let Ok(mut streams) = state.streams.lock()
                && let Some(entry) = streams.get_mut(stream_id)
                && entry.generation == captured_generation
            {
                entry.last_status = Some(416);
                match (entry.total_size, reported_total) {
                    (Some(old_total), Some(new_total)) if old_total != new_total => {
                        size_changed = true;
                        state.bump_stream_generation_locked(stream_id, entry);
                    }
                    (None, Some(new_total)) => {
                        entry.total_size = Some(new_total);
                        known_total = Some(new_total);
                    }
                    (Some(old_total), None) => {
                        known_total = Some(old_total);
                    }
                    _ => {}
                }
            }

            let eof = !size_changed && known_total.is_some_and(|t| expected_start >= t);
            Err(UpstreamFetchError::RangeNotSatisfiable {
                reported_total,
                eof,
                size_changed,
            })
        }
        other => {
            record_last_status(state, stream_id, captured_generation, other);
            Err(UpstreamFetchError::UpstreamStatus(other))
        }
    }
}

fn record_last_status(
    state: &TransportState,
    stream_id: &str,
    captured_generation: u64,
    status: u16,
) {
    if let Ok(mut streams) = state.streams.lock()
        && let Some(entry) = streams.get_mut(stream_id)
        && entry.generation == captured_generation
    {
        entry.last_status = Some(status);
    }
}

#[allow(clippy::too_many_arguments)]
fn commit_chunk_if_current(
    state: &TransportState,
    stream_id: &str,
    captured_generation: u64,
    chunk_index: u64,
    buf: Vec<u8>,
    resp_total: Option<u64>,
    content_type: String,
    status: u16,
    range_supported: bool,
) -> ChunkFetchResult {
    let arc = Arc::new(buf);
    let Ok(mut streams) = state.streams.lock() else {
        return Err(UpstreamFetchError::Network("streams lock poisoned".into()));
    };
    let Some(entry) = streams.get_mut(stream_id) else {
        return Err(UpstreamFetchError::StaleGeneration);
    };
    if entry.generation != captured_generation {
        return Err(UpstreamFetchError::StaleGeneration);
    }

    entry.last_status = Some(status);
    if !range_supported {
        entry.range_supported = false;
    }

    // If total_size was already known and upstream reports a different total_size,
    // treat upstream file as changed: bump generation and evict old chunks.
    if let (Some(old_total), Some(new_total)) = (entry.total_size, resp_total)
        && old_total != new_total
    {
        state.bump_stream_generation_locked(stream_id, entry);
        return Err(UpstreamFetchError::StaleGeneration);
    }

    if resp_total.is_some() {
        entry.total_size = resp_total;
    }
    entry.content_type = content_type.clone();
    let effective_total = entry.total_size;

    if let Ok(mut cache) = state.cache.lock() {
        cache.insert(
            ChunkKey {
                stream_id: stream_id.to_owned(),
                generation: captured_generation,
                chunk_index,
            },
            Arc::clone(&arc),
        );
    }

    Ok(FetchedChunk {
        data: arc,
        total_size: effective_total,
        content_type,
        generation: captured_generation,
    })
}

fn run_prefetch_worker(
    state: &TransportState,
    stream_id: &str,
    generation: u64,
    max_bytes: u64,
    cancel: &AtomicBool,
) {
    let chunks_needed = max_bytes.div_ceil(CHUNK_SIZE);
    for idx in 0..chunks_needed {
        if cancel.load(Ordering::Acquire) {
            break;
        }
        // Yield gently while active playback requests are in flight
        if state.active_requests.load(Ordering::Relaxed) > 0 {
            thread::sleep(Duration::from_millis(25));
            if cancel.load(Ordering::Acquire) {
                break;
            }
        }
        let key = ChunkKey {
            stream_id: stream_id.to_owned(),
            generation,
            chunk_index: idx,
        };
        let already_cached = state
            .cache
            .lock()
            .ok()
            .and_then(|mut c| c.get(&key))
            .is_some();
        if already_cached {
            continue;
        }
        let Ok(fetched) = get_or_fetch_chunk(state, stream_id, generation, idx) else {
            break;
        };
        if (fetched.data.len() as u64) < CHUNK_SIZE {
            break;
        }
        if let Some(total) = fetched.total_size
            && (idx + 1) * CHUNK_SIZE >= total
        {
            break;
        }
    }
}

fn handle_client(state: Arc<TransportState>, mut stream: TcpStream) {
    state.active_requests.fetch_add(1, Ordering::Relaxed);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    handle_client_inner(&state, &mut stream);
    state.active_requests.fetch_sub(1, Ordering::Relaxed);
}

fn handle_client_inner(state: &TransportState, stream: &mut TcpStream) {
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
    }
    let method = parts[0];
    let path = parts[1];
    if method != "GET" && method != "HEAD" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
        return;
    }

    let mut range_hdr: Option<String> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':')
            && k.eq_ignore_ascii_case("range")
        {
            range_hdr = Some(v.trim().to_owned());
        }
    }

    let Some(raw_id) = path.strip_prefix("/stream/") else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
    };
    let stream_id = sanitize_stream_id(raw_id.split('?').next().unwrap_or(raw_id));

    let upstream = state
        .streams
        .lock()
        .ok()
        .and_then(|s| s.get(&stream_id).cloned());
    let Some(mut upstream) = upstream else {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
    };

    // Ensure we know total_size & content_type by probing chunk 0 if needed
    if upstream.total_size.is_none() {
        let _ = get_or_fetch_chunk(state, &stream_id, upstream.generation, 0);
        if let Ok(s) = state.streams.lock()
            && let Some(refreshed) = s.get(&stream_id)
        {
            upstream = refreshed.clone();
        }
    }

    let Some(total_size) = upstream.total_size else {
        let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        return;
    };
    if total_size == 0 {
        let _ =
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    }

    let (is_partial, req_start, req_end) = if let Some(ref rh) = range_hdr {
        let Some((s, e_opt)) = parse_range_header(rh) else {
            let _ = stream
                .write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nConnection: close\r\n\r\n");
            return;
        };
        if s >= total_size {
            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_size}\r\nConnection: close\r\n\r\n"
                )
                .as_bytes(),
            );
            return;
        }
        let e = e_opt.unwrap_or(total_size - 1).min(total_size - 1);
        if e < s {
            let _ = stream
                .write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nConnection: close\r\n\r\n");
            return;
        }
        (true, s, e)
    } else {
        (false, 0, total_size - 1)
    };

    let generation = upstream.generation;
    let first_chunk_idx = req_start / CHUNK_SIZE;
    let first_chunk = if method == "HEAD" {
        None
    } else {
        match get_or_fetch_chunk(state, &stream_id, generation, first_chunk_idx) {
            Ok(fetched) => Some(fetched.data),
            Err(UpstreamFetchError::RangeNotSatisfiable {
                reported_total: Some(rt),
                ..
            }) => {
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{rt}\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
                return;
            }
            Err(_) => {
                let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
                return;
            }
        }
    };

    let content_length = req_end - req_start + 1;
    let header_block = if is_partial {
        format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {req_start}-{req_end}/{total_size}\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n",
            upstream.content_type
        )
    } else {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {content_length}\r\nConnection: close\r\n\r\n",
            upstream.content_type
        )
    };
    if stream.write_all(header_block.as_bytes()).is_err() {
        return;
    }
    if method == "HEAD" {
        return;
    }

    let mut cursor = req_start;
    let mut preloaded_first = first_chunk;
    while cursor <= req_end {
        let chunk_idx = cursor / CHUNK_SIZE;
        let offset_in_chunk = (cursor % CHUNK_SIZE) as usize;

        let chunk = if chunk_idx == first_chunk_idx && preloaded_first.is_some() {
            preloaded_first.take().unwrap()
        } else {
            match get_or_fetch_chunk(state, &stream_id, generation, chunk_idx) {
                Ok(fetched) => fetched.data,
                Err(_) => break,
            }
        };

        if offset_in_chunk >= chunk.len() {
            break;
        }
        let remaining = (req_end - cursor + 1) as usize;
        let to_write = (chunk.len() - offset_in_chunk).min(remaining);
        if stream
            .write_all(&chunk[offset_in_chunk..offset_in_chunk + to_write])
            .is_err()
        {
            break;
        }
        cursor += to_write as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn read_http_request(conn: &mut TcpStream) -> Option<(String, HashMap<String, String>)> {
        let cloned = conn.try_clone().ok()?;
        let mut reader = BufReader::new(cloned);
        let mut req_line = String::new();
        if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
            return None;
        }
        let path = req_line.split_whitespace().nth(1).unwrap_or("/").to_owned();
        let mut headers = HashMap::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                break;
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        Some((path, headers))
    }

    fn spawn_mock_range_server(payload: Vec<u8>) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
        let port = listener.local_addr().expect("addr").port();
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let data = payload.clone();
                thread::spawn(move || {
                    let Some((_, headers)) = read_http_request(&mut conn) else {
                        return;
                    };
                    let total = data.len() as u64;
                    let (start, end) = headers
                        .get("range")
                        .and_then(|v| parse_range_header(v))
                        .map(|(s, e)| (s, e.unwrap_or(total - 1).min(total - 1)))
                        .unwrap_or((0, total - 1));
                    if start >= total {
                        let hdr = format!(
                            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nConnection: close\r\n\r\n"
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                        return;
                    }
                    let slice = &data[start as usize..=end as usize];
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        slice.len()
                    );
                    let _ = conn.write_all(hdr.as_bytes());
                    let _ = conn.write_all(slice);
                });
            }
        });
        port
    }

    #[test]
    fn range_cache_prefetches_serves_partial_content_and_evicts_on_unregister() {
        let payload: Vec<u8> = (0..(1500 * 1024)).map(|i| (i % 251) as u8).collect();
        let mock_port = spawn_mock_range_server(payload.clone());
        let stream_id = format!("test-stream-{}", std::process::id());
        let local_url = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{mock_port}/video.mp4"),
            "{}".to_owned(),
        );
        assert!(local_url.starts_with("http://127.0.0.1:"));

        assert!(StreamTransport::prefetch(
            stream_id.clone(),
            2 * 1024 * 1024
        ));
        for _ in 0..40 {
            let stats: serde_json::Value =
                serde_json::from_str(&StreamTransport::stream_stats(stream_id.clone())).unwrap();
            if stats["cachedBytes"].as_u64().unwrap_or(0) == payload.len() as u64 {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }

        let stats: serde_json::Value =
            serde_json::from_str(&StreamTransport::stream_stats(stream_id.clone())).unwrap();
        assert_eq!(stats["cachedBytes"].as_u64(), Some(payload.len() as u64));

        let resp = ureq::get(&local_url)
            .header("Range", "bytes=1048500-1049000")
            .call()
            .expect("local range fetch");
        assert_eq!(resp.status().as_u16(), 206);
        let bytes = resp.into_body().read_to_vec().expect("read body");
        assert_eq!(bytes, &payload[1048500..=1049000]);

        assert!(StreamTransport::unregister_stream(stream_id.clone()));
        let after: serde_json::Value =
            serde_json::from_str(&StreamTransport::stream_stats(stream_id)).unwrap();
        assert_eq!(after["cachedBytes"].as_u64(), Some(0));
    }

    #[test]
    fn deterministic_buffer_sequential_mid_seek_and_tail_match_exact_bytes() {
        // 2.6 MiB deterministic buffer spanning 3 chunks (0, 1, tail 2)
        let size = 2 * 1024 * 1024 + 600 * 1024;
        let payload: Vec<u8> = (0..size)
            .map(|i: usize| ((i.wrapping_mul(31) ^ (i >> 8)) & 0xff) as u8)
            .collect();
        let mock_port = spawn_mock_range_server(payload.clone());
        let stream_id = format!("test-determ-{}", std::process::id());
        let local_url = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{mock_port}/movie.mkv"),
            "{}".to_owned(),
        );

        // 1. Sequential full read
        let full = ureq::get(&local_url)
            .call()
            .expect("full read")
            .into_body()
            .read_to_vec()
            .expect("full body");
        assert_eq!(full.len(), payload.len());
        assert_eq!(full, payload);

        // 2. Mid-file seek across chunk 1 -> chunk 2 boundary
        let mid_start = 1_500_000usize;
        let mid_end = 2_200_000usize;
        let mid_resp = ureq::get(&local_url)
            .header("Range", &format!("bytes={mid_start}-{mid_end}"))
            .call()
            .expect("mid seek");
        assert_eq!(mid_resp.status().as_u16(), 206);
        let mid_bytes = mid_resp.into_body().read_to_vec().expect("mid body");
        assert_eq!(mid_bytes, &payload[mid_start..=mid_end]);

        // 3. Tail chunk read to EOF
        let tail_start = size - 4096;
        let tail_resp = ureq::get(&local_url)
            .header("Range", &format!("bytes={tail_start}-"))
            .call()
            .expect("tail seek");
        assert_eq!(tail_resp.status().as_u16(), 206);
        let tail_bytes = tail_resp.into_body().read_to_vec().expect("tail body");
        assert_eq!(tail_bytes, &payload[tail_start..]);

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn nonzero_chunk_receiving_200_ok_is_never_cached_and_does_not_corrupt_reads() {
        let size = 2 * 1024 * 1024 + 128 * 1024;
        let payload: Vec<u8> = (0..size).map(|i| (i % 199) as u8).collect();
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().unwrap().port();
        let server_payload = payload.clone();
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let data = server_payload.clone();
                thread::spawn(move || {
                    let Some((_, headers)) = read_http_request(&mut conn) else {
                        return;
                    };
                    let req_start = headers
                        .get("range")
                        .and_then(|v| parse_range_header(v))
                        .map(|(s, _)| s)
                        .unwrap_or(0);
                    if req_start == 0 {
                        // Chunk 0 served properly as 206 so total_size is known
                        let end = (CHUNK_SIZE - 1).min(data.len() as u64 - 1);
                        let slice = &data[0..=end as usize];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes 0-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len(),
                            slice.len()
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                        let _ = conn.write_all(slice);
                    } else {
                        // Misbehaving upstream ignores Range for chunk > 0 and returns 200 OK from byte 0
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            data.len()
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                        let _ = conn.write_all(&data[..CHUNK_SIZE as usize]);
                    }
                });
            }
        });

        let stream_id = format!("test-200-nonzero-{}", std::process::id());
        let local_url = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{port}/video.mp4"),
            "{}".to_owned(),
        );

        let stream_gen = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;

        // Prime chunk 0
        let c0 = get_or_fetch_chunk(&TRANSPORT, &stream_id, stream_gen, 0).expect("chunk 0");
        assert_eq!(c0.data.as_slice(), &payload[..CHUNK_SIZE as usize]);

        // Request chunk 1 -> upstream returns 200 OK; must fail with UnexpectedFullResponse and NOT cache!
        let err = get_or_fetch_chunk(&TRANSPORT, &stream_id, stream_gen, 1).unwrap_err();
        assert_eq!(
            err,
            UpstreamFetchError::UnexpectedFullResponse { status: 200 }
        );

        let chunk1_cached = TRANSPORT.cache.lock().unwrap().get(&ChunkKey {
            stream_id: stream_id.clone(),
            generation: stream_gen,
            chunk_index: 1,
        });
        assert!(
            chunk1_cached.is_none(),
            "chunk 1 must not be cached from 200 OK"
        );

        // Local HTTP client requesting offset in chunk 1 must get 502, never byte-0 data
        let agent = ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .http_status_as_error(false)
                .build(),
        );
        let resp = agent
            .get(&local_url)
            .header(
                "Range",
                &format!("bytes={}-{}", CHUNK_SIZE, CHUNK_SIZE + 1023),
            )
            .call()
            .expect("local call");
        assert_eq!(resp.status().as_u16(), 502);

        let stats: serde_json::Value =
            serde_json::from_str(&StreamTransport::stream_stats(stream_id.clone())).unwrap();
        assert_eq!(stats["rangeSupported"].as_bool(), Some(false));

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn invalid_206_content_range_rejected_and_total_size_change_invalidates_generation() {
        let mode = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().unwrap().port();
        let server_mode = Arc::clone(&mode);
        let chunk_a = vec![0xAAu8; CHUNK_SIZE as usize];
        let chunk_b = vec![0xBBu8; CHUNK_SIZE as usize];
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let m = server_mode.load(Ordering::Acquire);
                let ca = chunk_a.clone();
                let cb = chunk_b.clone();
                thread::spawn(move || {
                    let Some((_, _)) = read_http_request(&mut conn) else {
                        return;
                    };
                    match m {
                        // Mode 0: valid chunk 0 of 2 MiB file
                        0 => {
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                CHUNK_SIZE - 1,
                                CHUNK_SIZE * 2,
                                CHUNK_SIZE
                            );
                            let _ = conn.write_all(hdr.as_bytes());
                            let _ = conn.write_all(&ca);
                        }
                        // Mode 1: mismatched start (returns 0-.. when chunk 1 was requested)
                        1 => {
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                CHUNK_SIZE - 1,
                                CHUNK_SIZE * 2,
                                CHUNK_SIZE
                            );
                            let _ = conn.write_all(hdr.as_bytes());
                            let _ = conn.write_all(&ca);
                        }
                        // Mode 2: body shorter than Content-Range claims (Content-Length disagrees with Content-Range)
                        2 => {
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n",
                                CHUNK_SIZE,
                                CHUNK_SIZE * 2 - 1,
                                CHUNK_SIZE * 2
                            );
                            let _ = conn.write_all(hdr.as_bytes());
                            let _ = conn.write_all(&cb[..1024]);
                        }
                        // Mode 3: upstream file changed total_size from 2 MiB to 3 MiB
                        _ => {
                            let hdr = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                CHUNK_SIZE,
                                CHUNK_SIZE * 2 - 1,
                                CHUNK_SIZE * 3,
                                CHUNK_SIZE
                            );
                            let _ = conn.write_all(hdr.as_bytes());
                            let _ = conn.write_all(&cb);
                        }
                    }
                });
            }
        });

        let stream_id = format!("test-206-strict-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{port}/video.mp4"),
            "{}".to_owned(),
        );
        let gen1 = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;

        // Valid chunk 0
        assert!(get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 0).is_ok());

        // Mode 1: mismatched start -> rejected, not cached
        mode.store(1, Ordering::Release);
        assert!(matches!(
            get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 1),
            Err(UpstreamFetchError::InvalidPartialResponse(_))
        ));
        assert!(
            TRANSPORT
                .cache
                .lock()
                .unwrap()
                .get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    generation: gen1,
                    chunk_index: 1,
                })
                .is_none()
        );

        // Mode 2: truncated body -> rejected, not cached
        mode.store(2, Ordering::Release);
        assert!(matches!(
            get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 1),
            Err(UpstreamFetchError::InvalidPartialResponse(_))
        ));

        // Mode 3: total_size changed -> bumps generation and evicts gen1 chunks
        mode.store(3, Ordering::Release);
        assert_eq!(
            get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 1).unwrap_err(),
            UpstreamFetchError::StaleGeneration
        );
        let gen2 = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;
        assert!(gen2 > gen1, "generation must bump when total_size changes");
        assert!(
            TRANSPORT
                .cache
                .lock()
                .unwrap()
                .get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    generation: gen1,
                    chunk_index: 0,
                })
                .is_none(),
            "old generation chunks must be evicted"
        );

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn status_416_past_eof_vs_upstream_size_shrink_and_403_last_status() {
        let server_total = Arc::new(AtomicU64::new(CHUNK_SIZE * 2));
        let force_status = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().unwrap().port();
        let st_total = Arc::clone(&server_total);
        let st_force = Arc::clone(&force_status);
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let total = st_total.load(Ordering::Acquire);
                let forced = st_force.load(Ordering::Acquire);
                thread::spawn(move || {
                    let Some((_, headers)) = read_http_request(&mut conn) else {
                        return;
                    };
                    if forced != 0 {
                        let hdr = format!(
                            "HTTP/1.1 {forced} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                        return;
                    }
                    let req_start = headers
                        .get("range")
                        .and_then(|v| parse_range_header(v))
                        .map(|(s, _)| s)
                        .unwrap_or(0);
                    if req_start >= total {
                        let hdr = format!(
                            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nConnection: close\r\n\r\n"
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                        return;
                    }
                    let end = (req_start + CHUNK_SIZE - 1).min(total - 1);
                    let len = (end - req_start + 1) as usize;
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {req_start}-{end}/{total}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
                    );
                    let _ = conn.write_all(hdr.as_bytes());
                    let _ = conn.write_all(&vec![0x55u8; len]);
                });
            }
        });

        let stream_id = format!("test-416-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{port}/video.mp4"),
            "{}".to_owned(),
        );
        let gen1 = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;

        // Prime chunk 0 (total = 2 MiB)
        assert!(get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 0).is_ok());

        // Case A: Request chunk 2 (offset 2 MiB == EOF) -> 416 with eof=true, size_changed=false
        let err_eof = get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 2).unwrap_err();
        assert_eq!(
            err_eof,
            UpstreamFetchError::RangeNotSatisfiable {
                reported_total: Some(CHUNK_SIZE * 2),
                eof: true,
                size_changed: false,
            }
        );
        // Generation stays gen1 and chunk 0 remains cached
        assert_eq!(
            TRANSPORT
                .streams
                .lock()
                .unwrap()
                .get(&stream_id)
                .unwrap()
                .generation,
            gen1
        );

        // Case B: Upstream shrinks to 1 MiB; requesting chunk 1 returns 416 bytes */1048576
        server_total.store(CHUNK_SIZE, Ordering::Release);
        let err_shrink = get_or_fetch_chunk(&TRANSPORT, &stream_id, gen1, 1).unwrap_err();
        assert_eq!(
            err_shrink,
            UpstreamFetchError::RangeNotSatisfiable {
                reported_total: Some(CHUNK_SIZE),
                eof: false,
                size_changed: true,
            }
        );
        let gen2 = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;
        assert!(gen2 > gen1, "shrink must invalidate old generation");
        assert!(
            TRANSPORT
                .cache
                .lock()
                .unwrap()
                .get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    generation: gen1,
                    chunk_index: 0,
                })
                .is_none()
        );

        // Case C: 403 expiry is recorded in stream_stats.lastStatus
        force_status.store(403, Ordering::Release);
        assert_eq!(
            get_or_fetch_chunk(&TRANSPORT, &stream_id, gen2, 0).unwrap_err(),
            UpstreamFetchError::UpstreamStatus(403)
        );
        let stats: serde_json::Value =
            serde_json::from_str(&StreamTransport::stream_stats(stream_id.clone())).unwrap();
        assert_eq!(stats["lastStatus"].as_u64(), Some(403));

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn single_flight_deduplicates_four_concurrent_readers_into_one_upstream_request() {
        let upstream_hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::clone(&upstream_hits);
        let payload = vec![0x7Au8; CHUNK_SIZE as usize];
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let hits_clone = Arc::clone(&hits);
                let data = payload.clone();
                thread::spawn(move || {
                    let Some((_, _)) = read_http_request(&mut conn) else {
                        return;
                    };
                    hits_clone.fetch_add(1, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(120));
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        CHUNK_SIZE - 1,
                        CHUNK_SIZE,
                        CHUNK_SIZE
                    );
                    let _ = conn.write_all(hdr.as_bytes());
                    let _ = conn.write_all(&data);
                });
            }
        });

        let stream_id = format!("test-sf-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{port}/video.mp4"),
            "{}".to_owned(),
        );
        let stream_gen = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;

        let barrier = Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let b = Arc::clone(&barrier);
                let sid = stream_id.clone();
                thread::spawn(move || {
                    b.wait();
                    get_or_fetch_chunk(&TRANSPORT, &sid, stream_gen, 0).expect("chunk 0")
                })
            })
            .collect();

        for h in handles {
            let chunk = h.join().expect("join");
            assert_eq!(chunk.data.len(), CHUNK_SIZE as usize);
            assert_eq!(chunk.data[0], 0x7A);
        }

        assert_eq!(
            upstream_hits.load(Ordering::SeqCst),
            1,
            "4 concurrent readers must issue exactly 1 upstream HTTP request"
        );

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn generation_isolation_prevents_stale_slow_fetch_from_backfilling_new_generation() {
        let slow_started = Arc::new(AtomicBool::new(false));
        let allow_slow_finish = Arc::new(AtomicBool::new(false));
        let listener_v1 = TcpListener::bind(("127.0.0.1", 0)).expect("bind v1");
        let port_v1 = listener_v1.local_addr().unwrap().port();
        let started_flag = Arc::clone(&slow_started);
        let finish_flag = Arc::clone(&allow_slow_finish);
        thread::spawn(move || {
            for incoming in listener_v1.incoming() {
                let Ok(mut conn) = incoming else { break };
                let sf = Arc::clone(&started_flag);
                let ff = Arc::clone(&finish_flag);
                thread::spawn(move || {
                    let Some((_, _)) = read_http_request(&mut conn) else {
                        return;
                    };
                    sf.store(true, Ordering::Release);
                    while !ff.load(Ordering::Acquire) {
                        thread::sleep(Duration::from_millis(10));
                    }
                    let data = vec![0x11u8; CHUNK_SIZE as usize];
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        CHUNK_SIZE - 1,
                        CHUNK_SIZE,
                        CHUNK_SIZE
                    );
                    let _ = conn.write_all(hdr.as_bytes());
                    let _ = conn.write_all(&data);
                });
            }
        });

        let payload_v2 = vec![0x22u8; CHUNK_SIZE as usize];
        let port_v2 = spawn_mock_range_server(payload_v2.clone());

        let stream_id = format!("test-gen-iso-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            stream_id.clone(),
            format!("http://127.0.0.1:{port_v1}/v1.mp4"),
            "{}".to_owned(),
        );
        let gen1 = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&stream_id)
            .unwrap()
            .generation;

        // Start slow gen1 fetch in background
        let sid_bg = stream_id.clone();
        let slow_handle = thread::spawn(move || get_or_fetch_chunk(&TRANSPORT, &sid_bg, gen1, 0));

        // Wait until gen1 request reached upstream
        for _ in 0..100 {
            if slow_started.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(slow_started.load(Ordering::Acquire));

        // Update upstream URL (preserve_cache = false) -> bumps to gen2
        let gen2 = StreamTransport::update_upstream_with_reset(
            stream_id.clone(),
            format!("http://127.0.0.1:{port_v2}/v2.mp4"),
            "{}".to_owned(),
            false,
        );
        assert!(gen2 > gen1);

        // Let slow gen1 response finish
        allow_slow_finish.store(true, Ordering::Release);
        let slow_res = slow_handle.join().expect("slow join");
        assert_eq!(slow_res.unwrap_err(), UpstreamFetchError::StaleGeneration);

        // Neither gen1 nor gen2 cache should contain v1 bytes, and total_size must still be None
        assert!(
            TRANSPORT
                .cache
                .lock()
                .unwrap()
                .get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    generation: gen1,
                    chunk_index: 0,
                })
                .is_none()
        );
        assert!(
            TRANSPORT
                .cache
                .lock()
                .unwrap()
                .get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    generation: gen2,
                    chunk_index: 0,
                })
                .is_none()
        );
        assert_eq!(
            TRANSPORT
                .streams
                .lock()
                .unwrap()
                .get(&stream_id)
                .unwrap()
                .total_size,
            None
        );

        // Fetching gen2 returns v2 bytes cleanly
        let c2 = get_or_fetch_chunk(&TRANSPORT, &stream_id, gen2, 0).expect("gen2 chunk 0");
        assert_eq!(c2.data[0], 0x22);

        StreamTransport::unregister_stream(stream_id);
    }

    #[test]
    fn redirect_strips_auth_headers_cross_origin_and_preserves_same_origin() {
        let cross_seen_headers: Arc<Mutex<HashMap<String, String>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let same_seen_headers: Arc<Mutex<HashMap<String, String>>> =
            Arc::new(Mutex::new(HashMap::new()));

        // Server B (different port -> cross-origin target)
        let listener_b = TcpListener::bind(("127.0.0.1", 0)).expect("bind B");
        let port_b = listener_b.local_addr().unwrap().port();
        let cross_capture = Arc::clone(&cross_seen_headers);
        thread::spawn(move || {
            for incoming in listener_b.incoming() {
                let Ok(mut conn) = incoming else { break };
                let cap = Arc::clone(&cross_capture);
                thread::spawn(move || {
                    let Some((_, headers)) = read_http_request(&mut conn) else {
                        return;
                    };
                    *cap.lock().unwrap() = headers;
                    let body = vec![0xCCu8; 1024];
                    let hdr = b"HTTP/1.1 206 Partial Content\r\n\
                                Content-Range: bytes 0-1023/1024\r\n\
                                Content-Length: 1024\r\nConnection: close\r\n\r\n";
                    let _ = conn.write_all(hdr);
                    let _ = conn.write_all(&body);
                });
            }
        });

        // Server A: /same -> 302 to /same-target (same origin), /cross -> 302 to Server B (cross origin)
        let listener_a = TcpListener::bind(("127.0.0.1", 0)).expect("bind A");
        let port_a = listener_a.local_addr().unwrap().port();
        let same_capture = Arc::clone(&same_seen_headers);
        thread::spawn(move || {
            for incoming in listener_a.incoming() {
                let Ok(mut conn) = incoming else { break };
                let cap = Arc::clone(&same_capture);
                thread::spawn(move || {
                    let Some((path, headers)) = read_http_request(&mut conn) else {
                        return;
                    };
                    if path == "/cross" {
                        let hdr = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port_b}/media.mp4\r\nConnection: close\r\n\r\n"
                        );
                        let _ = conn.write_all(hdr.as_bytes());
                    } else if path == "/same" {
                        let hdr = "HTTP/1.1 302 Found\r\nLocation: /same-target\r\nConnection: close\r\n\r\n";
                        let _ = conn.write_all(hdr.as_bytes());
                    } else {
                        *cap.lock().unwrap() = headers;
                        let body = vec![0xDDu8; 1024];
                        let hdr = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-1023/1024\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n";
                        let _ = conn.write_all(hdr.as_bytes());
                        let _ = conn.write_all(&body);
                    }
                });
            }
        });

        let headers_json = json!({
            "Authorization": "Bearer secret-token",
            "X-Emby-Token": "emby-secret",
            "X-MediaBrowser-Token": "mb-secret",
            "X-Emby-Authorization": "MediaBrowser Client=\"Nexus\"",
            "Cookie": "sid=abc",
            "X-Custom-Safe": "keep-me"
        })
        .to_string();

        // 1. Cross-origin redirect must strip all auth headers but keep non-sensitive headers
        let cross_id = format!("test-redir-cross-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            cross_id.clone(),
            format!("http://127.0.0.1:{port_a}/cross"),
            headers_json.clone(),
        );
        let cross_gen = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&cross_id)
            .unwrap()
            .generation;
        let res_cross = get_or_fetch_chunk(&TRANSPORT, &cross_id, cross_gen, 0).expect("cross");
        assert_eq!(res_cross.data[0], 0xCC);
        {
            let seen = cross_seen_headers.lock().unwrap();
            assert!(!seen.contains_key("authorization"));
            assert!(!seen.contains_key("x-emby-token"));
            assert!(!seen.contains_key("x-mediabrowser-token"));
            assert!(!seen.contains_key("x-emby-authorization"));
            assert!(!seen.contains_key("cookie"));
            assert_eq!(
                seen.get("x-custom-safe").map(String::as_str),
                Some("keep-me")
            );
        }
        StreamTransport::unregister_stream(cross_id);

        // 2. Same-origin redirect must preserve Authorization and X-Emby-Token
        let same_id = format!("test-redir-same-{}", std::process::id());
        let _ = StreamTransport::register_stream(
            same_id.clone(),
            format!("http://127.0.0.1:{port_a}/same"),
            headers_json,
        );
        let same_gen = TRANSPORT
            .streams
            .lock()
            .unwrap()
            .get(&same_id)
            .unwrap()
            .generation;
        let res_same = get_or_fetch_chunk(&TRANSPORT, &same_id, same_gen, 0).expect("same");
        assert_eq!(res_same.data[0], 0xDD);
        {
            let seen = same_seen_headers.lock().unwrap();
            assert_eq!(
                seen.get("authorization").map(String::as_str),
                Some("Bearer secret-token")
            );
            assert_eq!(
                seen.get("x-emby-token").map(String::as_str),
                Some("emby-secret")
            );
            assert_eq!(
                seen.get("x-custom-safe").map(String::as_str),
                Some("keep-me")
            );
        }
        StreamTransport::unregister_stream(same_id);
    }

    #[test]
    fn parse_range_and_content_range_handle_valid_and_invalid_inputs() {
        assert_eq!(parse_range_header("bytes=0-1023"), Some((0, Some(1023))));
        assert_eq!(parse_range_header("bytes=512-"), Some((512, None)));
        assert_eq!(parse_range_header("items=0-5"), None);
        assert_eq!(parse_content_range_total("bytes 0-1023/4096"), Some(4096));
        assert_eq!(parse_content_range_total("bytes 0-1023/*"), None);
        assert_eq!(
            parse_content_range_full("bytes 0-1023/4096"),
            Some((0, 1023, Some(4096)))
        );
        assert_eq!(
            parse_content_range_full("bytes 100-200/*"),
            Some((100, 200, None))
        );
        assert_eq!(parse_content_range_full("bytes 200-100/4096"), None);
        assert_eq!(parse_content_range_full("bytes 0-4096/4096"), None);
        assert_eq!(
            parse_content_range_unsatisfiable("bytes */4096"),
            Some(4096)
        );
        assert_eq!(parse_content_range_unsatisfiable("bytes 0-10/4096"), None);
        assert!(is_same_origin(
            "http://example.com:80/a",
            "http://EXAMPLE.COM/b"
        ));
        assert!(!is_same_origin(
            "http://example.com/a",
            "https://example.com/b"
        ));
        assert!(!is_same_origin(
            "http://127.0.0.1:8080/a",
            "http://127.0.0.1:8081/b"
        ));
    }
}
