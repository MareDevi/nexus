//! Shared by both NSH modules in the host. Producers never perform I/O.
pub mod redact;
mod runtime;
mod store;

pub use runtime::{dev_mpv_log, set_path};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{
    OnceLock,
    atomic::{AtomicU64, Ordering},
    mpsc::{self, Receiver, SyncSender},
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot;

const MAX_MESSAGE_BYTES: usize = 1024;
const MAX_ERROR_BYTES: usize = 2048;
const MAX_LOCATION_BYTES: usize = 256;
const MAX_STACK_BYTES: usize = 4096;
const MAX_CONTEXT_BYTES: usize = 4096;

pub const KNOWN_MODULES: &[&str] = &[
    "app", "auth", "http", "library", "cache", "playback", "mpv", "progress", "trackers",
    "shaders", "rife", "danmaku", "js",
];

// Default module and level mapping for legacy/well-known event codes.
fn definition(code: &str) -> Option<(&'static str, &'static str)> {
    Some(match code {
        "app.start" => ("app", "info"),
        "app.quit" => ("app", "info"),
        "app.gap" => ("app", "warn"),
        "app.unfinished" => ("app", "warn"),
        "auth.connect" => ("auth", "info"),
        "auth.ready" => ("auth", "info"),
        "auth.failed" => ("auth", "error"),
        "cache.memory" => ("cache", "debug"),
        "cache.disk" => ("cache", "debug"),
        "library.search_start" => ("library", "info"),
        "library.search_ready" => ("library", "info"),
        "library.search_failed" => ("library", "warn"),
        "library.search_stale" => ("library", "info"),
        "library.search_cancelled" => ("library", "info"),
        "library.detail_start" => ("library", "info"),
        "library.detail_ready" => ("library", "info"),
        "library.detail_failed" => ("library", "warn"),
        "library.detail_stale" => ("library", "info"),
        "library.refresh" => ("library", "info"),
        "library.failed" => ("library", "warn"),
        "playback.prepare" => ("playback", "info"),
        "playback.info" => ("playback", "info"),
        "playback.fallback" => ("playback", "warn"),
        "playback.failed" => ("playback", "error"),
        "mpv.proxy_init_failed" => ("mpv", "error"),
        "mpv.proxy_poll_failed" => ("mpv", "error"),
        "mpv.proxy_dispatch_failed" => ("mpv", "error"),
        "mpv.proxy_client_failed" => ("mpv", "error"),
        "mpv.proxy_listening" => ("mpv", "info"),
        "mpv.proxy_connected" => ("mpv", "info"),
        "mpv.proxy_closed" => ("mpv", "info"),
        "mpv.proxy_viewport" => ("mpv", "info"),
        "mpv.proxy_frame" => ("mpv", "info"),
        "mpv.load" => ("mpv", "info"),
        "mpv.loaded" => ("mpv", "info"),
        "mpv.shader_applied" => ("mpv", "info"),
        "mpv.gate_released" => ("mpv", "info"),
        "mpv.render_slow" => ("mpv", "warn"),
        "mpv.started" => ("mpv", "info"),
        "mpv.buffer" => ("mpv", "info"),
        "mpv.resume" => ("mpv", "recovered"),
        "mpv.backend_error" => ("mpv", "warn"),
        "mpv.error" => ("mpv", "error"),
        "mpv.end" => ("mpv", "info"),
        "progress.start" => ("progress", "info"),
        "progress.start_failed" => ("progress", "warn"),
        "progress.saved" => ("progress", "info"),
        "progress.failed" => ("progress", "warn"),
        "progress.recovered" => ("progress", "recovered"),
        "progress.stopped" => ("progress", "info"),
        "progress.stop_failed" => ("progress", "error"),
        _ => return None,
    })
}

pub fn normalize_module(module: &str, code: &str) -> String {
    let candidate = if !module.trim().is_empty() {
        module.trim().to_ascii_lowercase()
    } else if let Some((m, _)) = definition(code) {
        m.to_string()
    } else if let Some(prefix) = code.split('.').next().filter(|p| !p.is_empty()) {
        prefix.to_ascii_lowercase()
    } else {
        "app".to_string()
    };
    if KNOWN_MODULES.contains(&candidate.as_str()) {
        candidate
    } else {
        "app".to_string()
    }
}

pub fn normalize_level(level: &str, code: &str) -> String {
    let candidate = if !level.trim().is_empty() {
        level.trim().to_ascii_lowercase()
    } else if let Some((_, l)) = definition(code) {
        l.to_string()
    } else {
        "info".to_string()
    };
    match candidate.as_str() {
        "debug" | "info" | "warn" | "error" | "recovered" => candidate,
        "warning" => "warn".to_string(),
        "fatal" => "error".to_string(),
        _ => "info".to_string(),
    }
}

#[derive(Debug, Default, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Event {
    pub code: String,
    pub module: String,
    pub level: String,
    pub sid: u32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since_ack_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<u32>,
    #[serde(skip_serializing_if = "is_zero")]
    pub count: u32,
}

fn is_zero(v: &u32) -> bool {
    *v == 0
}

impl Event {
    pub fn new(code: &str, sid: u32) -> Self {
        let (module, level) = definition(code).unwrap_or(("", ""));
        Self {
            code: code.into(),
            module: module.into(),
            level: level.into(),
            sid,
            ..Self::default()
        }
    }

    pub fn log(module: &str, level: &str, message: impl Into<String>) -> Self {
        Self {
            module: module.into(),
            level: level.into(),
            message: message.into(),
            ..Self::default()
        }
    }

    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = code.into();
        self
    }

    pub fn with_sid(mut self, sid: u32) -> Self {
        self.sid = sid;
        self
    }

    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.message = message.into();
        self
    }

    pub fn with_error(mut self, error: impl Into<String>) -> Self {
        let s = error.into();
        if !s.trim().is_empty() {
            self.error = Some(s);
        }
        self
    }

    pub fn with_location(mut self, location: impl Into<String>) -> Self {
        let s = location.into();
        if !s.trim().is_empty() {
            self.location = Some(s);
        }
        self
    }

    pub fn with_stack(mut self, stack: impl Into<String>) -> Self {
        let s = stack.into();
        if !s.trim().is_empty() {
            self.stack = Some(s);
        }
        self
    }

    pub fn with_context(mut self, context: Value) -> Self {
        self.context = Some(context);
        self
    }

    pub fn with_level(mut self, level: impl Into<String>) -> Self {
        self.level = level.into();
        self
    }

    pub fn with_module(mut self, module: impl Into<String>) -> Self {
        self.module = module.into();
        self
    }

    fn sanitize(&mut self) {
        self.module = normalize_module(&self.module, &self.code);
        self.level = normalize_level(&self.level, &self.code);
        if self.code.len() > 128 {
            self.code = redact::truncate_str(&self.code, 128);
        }
        if !self.message.is_empty() {
            self.message = redact::truncate_str(&redact::redact_text(&self.message), MAX_MESSAGE_BYTES);
        }
        if let Some(err) = self.error.take() {
            let cleaned = redact::truncate_str(&redact::redact_text(&err), MAX_ERROR_BYTES);
            if !cleaned.trim().is_empty() {
                self.error = Some(cleaned);
            }
        }
        if let Some(loc) = self.location.take() {
            let cleaned = redact::truncate_str(&redact::redact_text(&loc), MAX_LOCATION_BYTES);
            if !cleaned.trim().is_empty() {
                self.location = Some(cleaned);
            }
        }
        if let Some(st) = self.stack.take() {
            let max_frames = if cfg!(debug_assertions) { 12 } else { 6 };
            let trimmed_frames: Vec<&str> = st.lines().take(max_frames).collect();
            let joined = trimmed_frames.join("\n");
            let cleaned = redact::truncate_str(&redact::redact_text(&joined), MAX_STACK_BYTES);
            if !cleaned.trim().is_empty() {
                self.stack = Some(cleaned);
            }
        }
        if let Some(mut ctx) = self.context.take() {
            redact::redact_json(&mut ctx);
            let serialized = ctx.to_string();
            if serialized.len() <= MAX_CONTEXT_BYTES {
                self.context = Some(ctx);
            } else {
                self.context = Some(json!({
                    "_truncated": redact::truncate_str(&serialized, MAX_CONTEXT_BYTES)
                }));
            }
        }
    }

    pub fn summary(&self) -> String {
        if !self.message.is_empty() {
            return self.message.clone();
        }
        let mut result = if !self.code.is_empty() {
            self.code.clone()
        } else {
            format!("{}.{}", self.module, self.level)
        };
        if let Some(status) = self.http {
            result.push_str(&format!(" · HTTP {status}"));
        }
        if let Some(ms) = self.ms {
            result.push_str(&format!(" · {ms} ms"));
        }
        if self.count > 1 {
            result.push_str(&format!(" × {}", self.count));
        }
        result
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Clone)]
pub(crate) struct Record {
    pub event: Event,
    pub at: i64,
    pub elapsed: u64,
    pub seq: u64,
    pub run: String,
}

struct Request {
    filter: Filter,
    reply: oneshot::Sender<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Filter {
    sid: String,
    module: String,
    level: String,
    search: String,
    codes: String,
    revision: String,
    before: i64,
    since: i64,
    sessions: bool,
    export: bool,
    counts_only: bool,
    runtime: bool,
    clear: bool,
    quit: bool,
}

struct Service {
    normal: SyncSender<Record>,
    urgent: SyncSender<Record>,
    commands: SyncSender<Request>,
    run: String,
    start: Instant,
    seq: AtomicU64,
    dropped: AtomicU64,
    verbose_until: AtomicU64,
}

static SERVICE: OnceLock<Service> = OnceLock::new();

fn service() -> &'static Service {
    SERVICE.get_or_init(|| {
        let (normal, events) = mpsc::sync_channel(1024);
        let (urgent, important) = mpsc::sync_channel(256);
        let (commands, requests) = mpsc::sync_channel(16);
        let run = format!("{:X}-{:X}", now(), std::process::id());
        let _ = std::thread::Builder::new()
            .name("nexus-diagnostics".into())
            .spawn(move || worker(events, important, requests));
        Service {
            normal,
            urgent,
            commands,
            run,
            start: Instant::now(),
            seq: AtomicU64::new(1),
            dropped: AtomicU64::new(0),
            verbose_until: AtomicU64::new(0),
        }
    })
}

pub fn record_json(input: &str) -> bool {
    if input.len() > 65536 {
        return false;
    }
    let Ok(event) = serde_json::from_str::<Event>(input) else {
        return false;
    };
    if event.code.is_empty() && event.message.trim().is_empty() {
        return false;
    }
    // Lifecycle markers reserved for the native host.
    if matches!(event.code.as_str(), "app.quit" | "app.gap" | "app.unfinished") {
        return false;
    }
    record(event)
}

impl Service {
    fn capture(&self, mut event: Event) -> Record {
        event.sanitize();
        Record {
            event,
            at: now(),
            elapsed: self.start.elapsed().as_millis() as u64,
            seq: self.seq.fetch_add(1, Ordering::Relaxed),
            run: self.run.clone(),
        }
    }
    fn remaining(&self) -> u64 {
        self.verbose_until
            .load(Ordering::Relaxed)
            .saturating_sub(self.start.elapsed().as_secs())
    }
}

pub fn verbose(enabled: bool) {
    let svc = service();
    svc.verbose_until.store(
        if enabled {
            svc.start.elapsed().as_secs() + 900
        } else {
            0
        },
        Ordering::Relaxed,
    );
}

pub fn record(mut event: Event) -> bool {
    if event
        .http
        .is_some_and(|status| !(100..=599).contains(&status))
    {
        return false;
    }
    event.module = normalize_module(&event.module, &event.code);
    event.level = normalize_level(&event.level, &event.code);
    let svc = service();
    if event.level == "debug" && !cfg!(debug_assertions) && svc.remaining() == 0 {
        return true;
    }
    let urgent = matches!(event.level.as_str(), "warn" | "error" | "recovered")
        || matches!(
            event.code.as_str(),
            "app.quit" | "progress.stopped" | "mpv.end"
        );
    let tx = if urgent { &svc.urgent } else { &svc.normal };
    let ok = tx.try_send(svc.capture(event)).is_ok();
    if !ok {
        svc.dropped.fetch_add(1, Ordering::Relaxed);
    }
    ok
}

pub async fn query(input: String) -> String {
    if input.len() > 4096 {
        return error("query_too_long");
    }
    let Ok(filter) = serde_json::from_str(&input) else {
        return error("invalid_query");
    };
    let (reply, rx) = oneshot::channel();
    if service()
        .commands
        .try_send(Request { filter, reply })
        .is_err()
    {
        return error("query_busy");
    }
    rx.await.unwrap_or_else(|_| error("query_unavailable"))
}

pub async fn clear() -> String {
    query(r#"{"clear":true}"#.into()).await
}

fn error(message: &str) -> String {
    json!({"error":message}).to_string()
}

fn worker(events: Receiver<Record>, important: Receiver<Record>, requests: Receiver<Request>) {
    let svc = service();
    let mut db = store::Storage::open();
    let mut batch = Vec::with_capacity(64);
    loop {
        let request = requests.try_recv().ok();
        batch.extend(important.try_iter().take(48));
        batch.extend(events.try_iter().take(64 - batch.len()));
        let lost = svc.dropped.swap(0, Ordering::Relaxed);
        if lost > 0 {
            let mut gap = Event::new("app.gap", 0);
            gap.count = lost.min(u32::MAX as u64) as u32;
            batch.push(svc.capture(gap));
        }
        if batch.is_empty() && request.is_none() {
            match events.recv_timeout(Duration::from_millis(40)) {
                Ok(event) => batch.push(event),
                Err(_) => continue,
            }
        }
        if !batch.is_empty() {
            batch.sort_by_key(|row| row.seq);
            db.write(&batch);
            for r in batch.drain(..) {
                runtime::emit(&r);
            }
        }
        if let Some(Request { filter, reply }) = request {
            let response = if filter.quit {
                batch.extend(important.try_iter().take(128));
                batch.extend(events.try_iter().take(1024));
                batch.push(svc.capture(Event::new("app.quit", 0)));
                batch.sort_by_key(|row| row.seq);
                db.write(&batch);
                batch.clear();
                String::new()
            } else if filter.clear {
                db.clear()
                    .unwrap_or_else(|_| error("clear_failed"))
            } else if filter.runtime {
                runtime::tail()
            } else {
                db.query(&filter)
                    .unwrap_or_else(|_| error("query_failed"))
            };
            let _ = reply.send(response);
        }
    }
}
