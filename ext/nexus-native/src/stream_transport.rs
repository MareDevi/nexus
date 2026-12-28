//! Nexus Stream Transport: lightweight localhost HTTP/1.1 Range Cache proxy.
//!
//! Serves `libmpv` from `127.0.0.1:<ephemeral_port>/stream/<id>` with a shared
//! 1 MiB chunk LRU cache, low-priority background prefetching for next-episode
//! instant start, and hot upstream URL swapping for route failover.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use nsh_core::prelude::*;
use serde_json::json;

const CHUNK_SIZE: u64 = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_CACHE_BYTES: usize = 96 * 1024 * 1024; // 96 MiB
const MAX_PREFETCH_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB safety cap

#[derive(Clone, Debug)]
struct StreamUpstream {
    url: String,
    headers: Vec<(String, String)>,
    total_size: Option<u64>,
    content_type: String,
    prefetch_cancel: Arc<AtomicBool>,
    prefetching: Arc<AtomicBool>,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct ChunkKey {
    stream_id: String,
    chunk_index: u64,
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

    fn cached_bytes_for(&self, stream_id: &str) -> u64 {
        self.chunks
            .iter()
            .filter(|(k, _)| k.stream_id == stream_id)
            .map(|(_, v)| v.len() as u64)
            .sum()
    }
}

struct TransportState {
    port: Mutex<Option<u16>>,
    streams: Mutex<HashMap<String, StreamUpstream>>,
    cache: Mutex<ChunkCache>,
    agent: ureq::Agent,
    active_requests: AtomicU64,
}

impl TransportState {
    fn new() -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_recv_response(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .build();
        Self {
            port: Mutex::new(None),
            streams: Mutex::new(HashMap::new()),
            cache: Mutex::new(ChunkCache::new(DEFAULT_MAX_CACHE_BYTES)),
            agent: ureq::Agent::new_with_config(config),
            active_requests: AtomicU64::new(0),
        }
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
        if clean_id.is_empty() || !(clean_url.starts_with("http://") || clean_url.starts_with("https://")) {
            return String::new();
        }
        let Some(port) = ensure_server_started(&TRANSPORT) else {
            return String::new();
        };
        let headers = parse_headers_json(&headers_json);
        if let Ok(mut guard) = TRANSPORT.streams.lock() {
            if let Some(prev) = guard.get(&clean_id) {
                prev.prefetch_cancel.store(true, Ordering::Release);
            }
            guard.insert(
                clean_id.clone(),
                StreamUpstream {
                    url: clean_url,
                    headers,
                    total_size: None,
                    content_type: "application/octet-stream".to_owned(),
                    prefetch_cancel: Arc::new(AtomicBool::new(false)),
                    prefetching: Arc::new(AtomicBool::new(false)),
                },
            );
        }
        format!("http://127.0.0.1:{port}/stream/{clean_id}")
    }

    /// Updates an existing stream's upstream URL and headers (e.g. during route failover).
    pub fn update_upstream(id: String, url: String, headers_json: String) -> bool {
        let clean_id = sanitize_stream_id(&id);
        let clean_url = url.trim().to_owned();
        if clean_id.is_empty() || !(clean_url.starts_with("http://") || clean_url.starts_with("https://")) {
            return false;
        }
        let headers = parse_headers_json(&headers_json);
        let Ok(mut guard) = TRANSPORT.streams.lock() else {
            return false;
        };
        let Some(entry) = guard.get_mut(&clean_id) else {
            return false;
        };
        entry.url = clean_url;
        entry.headers = headers;
        true
    }

    /// Starts low-priority background prefetching of the first `max_bytes` into the shared LRU cache.
    pub fn prefetch(id: String, max_bytes: u64) -> bool {
        let clean_id = sanitize_stream_id(&id);
        let clamped_bytes = max_bytes.clamp(CHUNK_SIZE, MAX_PREFETCH_BYTES);
        let (cancel, prefetching) = {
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
                Arc::clone(&entry.prefetch_cancel),
                Arc::clone(&entry.prefetching),
            )
        };

        let state = Arc::clone(&TRANSPORT);
        let worker_id = clean_id.clone();
        let spawn_res = thread::Builder::new()
            .name(format!("nexus-prefetch-{clean_id}"))
            .spawn(move || {
                run_prefetch_worker(&state, &worker_id, clamped_bytes, &cancel);
                prefetching.store(false, Ordering::Release);
            });
        if spawn_res.is_err() {
            if let Ok(guard) = TRANSPORT.streams.lock()
                && let Some(entry) = guard.get(&clean_id)
            {
                entry.prefetching.store(false, Ordering::Release);
            }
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

    /// Unregisters a stream and evicts its cached chunks.
    pub fn unregister_stream(id: String) -> bool {
        let clean_id = sanitize_stream_id(&id);
        if let Ok(mut guard) = TRANSPORT.streams.lock()
            && let Some(entry) = guard.remove(&clean_id)
        {
            entry.prefetch_cancel.store(true, Ordering::Release);
        }
        if let Ok(mut cache) = TRANSPORT.cache.lock() {
            cache.remove_stream(&clean_id);
        }
        true
    }

    /// Returns JSON stats for `id`: `{"cachedBytes":..., "prefetching":..., "totalSize":...}`.
    pub fn stream_stats(id: String) -> String {
        let clean_id = sanitize_stream_id(&id);
        let cached_bytes = TRANSPORT
            .cache
            .lock()
            .map(|c| c.cached_bytes_for(&clean_id))
            .unwrap_or(0);
        let (prefetching, total_size) = TRANSPORT
            .streams
            .lock()
            .ok()
            .and_then(|s| {
                s.get(&clean_id)
                    .map(|e| (e.prefetching.load(Ordering::Acquire), e.total_size))
            })
            .unwrap_or((false, None));
        json!({
            "cachedBytes": cached_bytes,
            "prefetching": prefetching,
            "totalSize": total_size,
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

fn parse_content_range_total(header: &str) -> Option<u64> {
    let (_, total_str) = header.trim().rsplit_once('/')?;
    if total_str == "*" {
        return None;
    }
    total_str.trim().parse::<u64>().ok()
}

fn fetch_upstream_chunk(
    state: &TransportState,
    stream_id: &str,
    chunk_index: u64,
) -> Option<(Arc<Vec<u8>>, Option<u64>, String)> {
    let upstream = state.streams.lock().ok()?.get(stream_id)?.clone();
    let start = chunk_index * CHUNK_SIZE;
    let end = start + CHUNK_SIZE - 1;

    let mut req = state
        .agent
        .get(&upstream.url)
        .header("Range", &format!("bytes={start}-{end}"));
    for (k, v) in &upstream.headers {
        req = req.header(k, v);
    }

    let mut resp = req.call().ok()?;
    let status = resp.status().as_u16();
    if status != 206 && status != 200 {
        return None;
    }

    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();

    let total_size = resp
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_content_range_total)
        .or_else(|| {
            if status == 200 {
                resp.headers()
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
            } else {
                None
            }
        });

    let mut buf = Vec::with_capacity(CHUNK_SIZE as usize);
    let mut reader = resp.body_mut().as_reader().take(CHUNK_SIZE);
    reader.read_to_end(&mut buf).ok()?;
    if buf.is_empty() {
        return None;
    }

    let arc = Arc::new(buf);
    if let Ok(mut streams) = state.streams.lock()
        && let Some(entry) = streams.get_mut(stream_id)
    {
        if total_size.is_some() {
            entry.total_size = total_size;
        }
        entry.content_type = content_type.clone();
    }
    if let Ok(mut cache) = state.cache.lock() {
        cache.insert(
            ChunkKey {
                stream_id: stream_id.to_owned(),
                chunk_index,
            },
            Arc::clone(&arc),
        );
    }
    Some((arc, total_size, content_type))
}

fn run_prefetch_worker(
    state: &TransportState,
    stream_id: &str,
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
        let already_cached = state
            .cache
            .lock()
            .ok()
            .and_then(|mut c| {
                c.get(&ChunkKey {
                    stream_id: stream_id.to_owned(),
                    chunk_index: idx,
                })
            })
            .is_some();
        if already_cached {
            continue;
        }
        let Some((data, total_size, _)) = fetch_upstream_chunk(state, stream_id, idx) else {
            break;
        };
        if (data.len() as u64) < CHUNK_SIZE {
            break;
        }
        if let Some(total) = total_size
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
        let chunk0 = state
            .cache
            .lock()
            .ok()
            .and_then(|mut c| {
                c.get(&ChunkKey {
                    stream_id: stream_id.clone(),
                    chunk_index: 0,
                })
            });
        if chunk0.is_none() {
            let _ = fetch_upstream_chunk(state, &stream_id, 0);
        }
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
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    }

    let (is_partial, req_start, req_end) = if let Some(ref rh) = range_hdr {
        let Some((s, e_opt)) = parse_range_header(rh) else {
            let _ = stream.write_all(
                b"HTTP/1.1 416 Range Not Satisfiable\r\nConnection: close\r\n\r\n",
            );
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
            let _ = stream.write_all(
                b"HTTP/1.1 416 Range Not Satisfiable\r\nConnection: close\r\n\r\n",
            );
            return;
        }
        (true, s, e)
    } else {
        (false, 0, total_size - 1)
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
    while cursor <= req_end {
        let chunk_idx = cursor / CHUNK_SIZE;
        let offset_in_chunk = (cursor % CHUNK_SIZE) as usize;

        let cached = state.cache.lock().ok().and_then(|mut c| {
            c.get(&ChunkKey {
                stream_id: stream_id.clone(),
                chunk_index: chunk_idx,
            })
        });

        let chunk = match cached {
            Some(c) => c,
            None => match fetch_upstream_chunk(state, &stream_id, chunk_idx) {
                Some((c, _, _)) => c,
                None => break,
            },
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

    fn spawn_mock_range_server(payload: Vec<u8>) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind mock server");
        let port = listener.local_addr().expect("addr").port();
        thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut conn) = incoming else { break };
                let data = payload.clone();
                thread::spawn(move || {
                    let Ok(cloned) = conn.try_clone() else { return };
                    let mut reader = BufReader::new(cloned);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                        return;
                    }
                    let mut range_hdr = None;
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
                    let total = data.len() as u64;
                    let (start, end) = range_hdr
                        .as_deref()
                        .and_then(parse_range_header)
                        .map(|(s, e)| (s, e.unwrap_or(total - 1).min(total - 1)))
                        .unwrap_or((0, total - 1));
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

        assert!(StreamTransport::prefetch(stream_id.clone(), 2 * 1024 * 1024));
        // Wait briefly for background prefetch of 1.5 MiB local mock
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

        // Fetch a cross-chunk range from localhost StreamTransport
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
    fn parse_range_and_content_range_handle_valid_and_invalid_inputs() {
        assert_eq!(parse_range_header("bytes=0-1023"), Some((0, Some(1023))));
        assert_eq!(parse_range_header("bytes=512-"), Some((512, None)));
        assert_eq!(parse_range_header("items=0-5"), None);
        assert_eq!(parse_content_range_total("bytes 0-1023/4096"), Some(4096));
        assert_eq!(parse_content_range_total("bytes 0-1023/*"), None);
    }
}
