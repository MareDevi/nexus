//! Shared by both NSH modules in the Linux host. Producers never perform I/O.
mod runtime;
mod store;
pub use runtime::set_path;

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
fn definition(code: &str) -> Option<(&'static str, &'static str, &'static str)> {
    Some(match code {
        "app.start" => ("app", "info", "应用启动"),
        "app.quit" => ("app", "info", "正常退出"),
        "app.gap" => ("app", "warn", "队列拥塞，部分事件未记录"),
        "app.unfinished" => ("app", "warn", "上次运行缺少退出记录"),
        "auth.connect" => ("auth", "info", "正在连接服务器"),
        "auth.ready" => ("auth", "info", "已连接服务器"),
        "auth.failed" => ("auth", "error", "连接或认证失败"),
        "cache.memory" => ("cache", "debug", "命中内存缓存"),
        "cache.disk" => ("cache", "debug", "已读取本机快照"),
        "library.search_start" => ("library", "info", "搜索开始"),
        "library.search_ready" => ("library", "info", "搜索完成"),
        "library.search_failed" => ("library", "warn", "搜索失败"),
        "library.search_stale" => ("library", "info", "搜索结果已过期"),
        "library.search_cancelled" => ("library", "info", "搜索已取消"),
        "library.detail_start" => ("library", "info", "加载详情开始"),
        "library.detail_ready" => ("library", "info", "加载详情完成"),
        "library.detail_failed" => ("library", "warn", "加载详情失败"),
        "library.detail_stale" => ("library", "info", "加载详情结果已过期"),
        "library.refresh" => ("library", "info", "媒体库刷新完成"),
        "library.failed" => ("library", "warn", "媒体库刷新失败"),
        "playback.prepare" => ("playback", "info", "正在准备播放"),
        "playback.info" => ("playback", "info", "已获取播放信息"),
        "playback.fallback" => ("playback", "warn", "获取播放信息失败，尝试直连"),
        "playback.failed" => ("playback", "error", "准备播放失败"),
        "mpv.proxy_init_failed" => ("mpv", "error", "Wayland 代理初始化失败"),
        "mpv.proxy_poll_failed" => ("mpv", "error", "Wayland 代理轮询失败"),
        "mpv.proxy_dispatch_failed" => ("mpv", "error", "Wayland 代理分发事件失败"),
        "mpv.proxy_client_failed" => ("mpv", "error", "Wayland 代理接入客户端失败"),
        "mpv.proxy_listening" => ("mpv", "info", "Wayland 代理开始监听"),
        "mpv.proxy_connected" => ("mpv", "info", "Wayland 代理客户端已连接"),
        "mpv.proxy_closed" => ("mpv", "info", "Wayland 代理工作线程结束"),
        "mpv.proxy_viewport" => ("mpv", "info", "Wayland 代理收到首个有效视口"),
        "mpv.proxy_frame" => ("mpv", "info", "Wayland 代理收到首帧"),
        "mpv.load" => ("mpv", "info", "请求加载媒体"),
        "mpv.loaded" => ("mpv", "info", "媒体已加载"),
        "mpv.started" => ("mpv", "info", "开始播放"),
        "mpv.buffer" => ("mpv", "info", "缓冲开始"),
        "mpv.resume" => ("mpv", "recovered", "缓冲结束"),
        "mpv.backend_error" => ("mpv", "warn", "播放后端报告错误"),
        "mpv.error" => ("mpv", "error", "播放器出错"),
        "mpv.end" => ("mpv", "info", "结束播放"),
        "progress.start" => ("progress", "info", "开始上报成功"),
        "progress.start_failed" => ("progress", "warn", "开始上报失败"),
        "progress.saved" => ("progress", "info", "播放进度上报成功"),
        "progress.failed" => ("progress", "warn", "播放进度上报失败"),
        "progress.recovered" => ("progress", "recovered", "进度上报恢复"),
        "progress.stopped" => ("progress", "info", "退出上报成功"),
        "progress.stop_failed" => ("progress", "error", "退出时未能保存进度"),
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
    fn label(&self) -> String {
        let mut result = String::from(definition(&self.code).map(|d| d.2).unwrap_or("未知事件"));
        if let Some(status) = self.http {
            result.push_str(&format!(" · HTTP {status}"));
        }
        if let Some(ms) = self.ms {
            result.push_str(&format!(" · {ms} ms"));
        }
        if self.count > 1 {
            if self.code == "progress.recovered" {
                result.push_str(&format!(" · 此前连续失败 {} 次", self.count));
            } else {
                result.push_str(&format!(" × {}", self.count));
            }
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
    let Some((_, level, _)) = definition(&event.code) else {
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
        return error("筛选条件过长");
    }
    let Ok(filter) = serde_json::from_str(&input) else {
        return error("查询参数无效");
    };
    let (reply, rx) = oneshot::channel();
    if service()
        .commands
        .try_send(Request { filter, reply })
        .is_err()
    {
        return error("诊断服务繁忙，请稍后重试");
    }
    rx.await.unwrap_or_else(|_| error("诊断服务不可用"))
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
                    .unwrap_or_else(|_| error("读取诊断记录失败"))
            };
            let _ = reply.send(response);
        }
    }
}
