//! Shared by both NSH modules in the Linux host. Producers never perform I/O.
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

// The templates are also the complete allowlist for runtime log previews.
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

#[derive(Debug, Default, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub struct Event {
    pub code: String,
    pub sid: u32,
    pub http: Option<u16>,
    pub ms: Option<u32>,
    pub request: Option<u32>,
    pub since_ack_ms: Option<u32>,
    pub position: Option<u32>,
    pub confirmed: Option<u32>,
    pub count: u32,
}

impl Event {
    pub fn new(code: &str, sid: u32) -> Self {
        Self {
            code: code.into(),
            sid,
            ..Self::default()
        }
    }
    fn summary(&self) -> String {
        let mut result = self.code.clone();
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
struct Record {
    event: Event,
    at: i64,
    elapsed: u64,
    seq: u64,
    run: String,
}

struct Request {
    filter: Filter,
    reply: oneshot::Sender<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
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
    runtime: bool,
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
        let (urgent, important) = mpsc::sync_channel(128);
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
    input.len() <= 2048
        && serde_json::from_str::<Event>(input).is_ok_and(|event| {
            // Lifecycle markers and player events belong to the native host.
            if event.code.starts_with("mpv.")
                || (event.code.starts_with("app.") && event.code != "app.start")
            {
                return false;
            }
            record(event)
        })
}

impl Service {
    fn capture(&self, event: Event) -> Record {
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

pub fn record(event: Event) -> bool {
    let Some((_, level)) = definition(&event.code) else {
        return false;
    };
    if event
        .http
        .is_some_and(|status| !(100..=599).contains(&status))
    {
        return false;
    }
    let svc = service();
    if level == "debug" && svc.remaining() == 0 {
        return true;
    }
    let tx = if matches!(level, "warn" | "error" | "recovered")
        || matches!(
            event.code.as_str(),
            "app.quit" | "progress.stopped" | "mpv.end"
        ) {
        &svc.urgent
    } else {
        &svc.normal
    };
    let ok = tx.try_send(svc.capture(event)).is_ok();
    if !ok {
        svc.dropped.fetch_add(1, Ordering::Relaxed);
    }
    ok
}

pub async fn query(input: String) -> String {
    if input.len() > 2048 {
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
                // Bound the drain even if a producer keeps submitting on shutdown.
                batch.extend(important.try_iter().take(128));
                batch.extend(events.try_iter().take(1024));
                batch.push(svc.capture(Event::new("app.quit", 0)));
                batch.sort_by_key(|row| row.seq);
                db.write(&batch);
                batch.clear();
                String::new()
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
