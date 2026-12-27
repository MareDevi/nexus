use crate::{Record, definition};
use serde_json::json;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::OnceLock;

static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
pub fn set_path(path: Option<PathBuf>) {
    let _ = PATH.set(path);
}

#[cfg(debug_assertions)]
fn redact_url_queries(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find("://") {
        let after_scheme = idx + 3;
        let url_end = rest[after_scheme..]
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ']'))
            .map_or(rest.len(), |offset| after_scheme + offset);
        let segment = &rest[..url_end];
        if let Some(q) = segment[after_scheme..].find('?') {
            out.push_str(&segment[..after_scheme + q]);
            out.push_str("?<redacted>");
        } else {
            out.push_str(segment);
        }
        rest = &rest[url_end..];
    }
    out.push_str(rest);
    out
}

/// Emits raw mpv backend error/warning lines to the dev terminal only.
/// Uses target `mpv`, which `parse()` reduces to `native` with no raw text
/// so nothing crosses the diagnostics UI boundary.
pub fn dev_mpv_log(level: &str, prefix: &str, text: &str) {
    #[cfg(debug_assertions)]
    {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let priority = match level {
            "fatal" | "error" => log::Level::Error,
            "warn" => log::Level::Warn,
            _ => return,
        };
        let safe = redact_url_queries(trimmed);
        log::log!(target: "mpv", priority, "[{prefix}] {safe}");
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (level, prefix, text);
    }
}

pub(super) fn emit(row: &Record) {
    let e = &row.event;
    let Some((_, level)) = definition(&e.code) else {
        return;
    };
    let target = match e.code.split('.').next() {
        Some("mpv") => "nexus::mpv",
        Some("progress" | "playback") => "nexus::playback",
        Some("auth") => "nexus::auth",
        Some("library" | "cache") => "nexus::library",
        _ => "nexus::app",
    };
    let priority = match level {
        "error" => log::Level::Error,
        "warn" => log::Level::Warn,
        "debug" => log::Level::Debug,
        _ => log::Level::Info,
    };
    log::log!(target:target,priority,"sid={}-{} {} http={}",row.run,e.sid,e.code,e.http.unwrap_or_default());
}

fn clock(s: &str) -> bool {
    s.len() == 24
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'T',
            13 | 16 => b == b':',
            19 => b == b'.',
            23 => b == b'Z',
            _ => b.is_ascii_digit(),
        })
}

// Even panic continuations and JS errors may contain credentials. Rebuild only
// messages emitted by our own formatter. No raw fields cross the UI boundary.
fn parse(line: &str) -> Option<serde_json::Value> {
    let mut parts = line.split_ascii_whitespace();
    let at = parts.next()?;
    let level = parts.next()?;
    let source = parts.next()?.strip_suffix(':')?;
    if !clock(at) || !matches!(level, "ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE") {
        return None;
    }
    let target = match source {
        "js" | "panic" | "nexus::mpv" | "nexus::auth" | "nexus::library" | "nexus::playback"
        | "nexus::app" => source,
        _ => "native",
    };
    let mut sid = "";
    let mut code = "";
    let mut http = 0u16;
    if target.starts_with("nexus::")
        && let Some(id) = parts.next().and_then(|s| s.strip_prefix("sid="))
        && id.len() <= 48
        && id.split('-').count() == 3
        && id
            .split('-')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_hexdigit()))
        && let Some(known) = parts.next().filter(|code| definition(code).is_some())
        && let Some(status) = parts
            .next()
            .and_then(|s| s.strip_prefix("http="))
            .and_then(|s| s.parse::<u16>().ok())
        && parts.next().is_none()
    {
        sid = id;
        code = known;
        http = status;
    }
    Some(json!({"time":at,"level":level,"source":target,"sid":sid,"code":code,"http":http}))
}

pub(super) fn tail() -> String {
    let Some(path) = PATH.get().and_then(Option::as_ref) else {
        return json!({"state":"host"}).to_string();
    };
    let read = || -> std::io::Result<String> {
        let mut f = std::fs::File::open(path)?;
        let size = f.metadata()?.len();
        let start = size.saturating_sub(128 * 1024);
        f.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        f.take(128 * 1024).read_to_end(&mut bytes)?;
        let raw = String::from_utf8_lossy(&bytes);
        let mut skipped = 0;
        let rows: Vec<_> = raw
            .lines()
            .skip(usize::from(start > 0))
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .filter_map(|s| {
                let row = parse(s);
                if row.is_none() {
                    skipped += 1;
                }
                row
            })
            .take(300)
            .collect();
        Ok(json!({"state":"file","rows":rows,"skipped":skipped,"size":size}).to_string())
    };
    read().unwrap_or_else(|err|json!({"state":if err.kind()==std::io::ErrorKind::NotFound{"waiting"}else{"unavailable"}}).to_string())
}

#[test]
fn only_safe_templates_reach_preview() {
    for s in [
        "js: token=private",
        "panic: /home/private",
        "mpv: [vo/libmpv] private",
        "nexus::mpv: sid=AB-42-1 mpv.load http=0 url=private",
        "private: stack",
    ] {
        let r = parse(&format!("2026-01-02T00:00:00.000Z ERROR {s}")).unwrap();
        assert!(!r.to_string().contains("private"));
    }
    let r = parse(
        "2026-01-02T00:00:00.000Z WARN  nexus::playback: sid=AB-1-2 progress.stop_failed http=503",
    )
    .unwrap();
    assert_eq!(r["sid"], "AB-1-2");
    assert_eq!(r["code"], "progress.stop_failed");
    assert_eq!(r["http"], 503);
}

#[cfg(debug_assertions)]
#[test]
fn redacts_query_strings_in_dev_mpv_logs() {
    assert_eq!(
        redact_url_queries("failed to open https://emby.local/video?api_key=secret&x=1 (403)"),
        "failed to open https://emby.local/video?<redacted> (403)"
    );
    assert_eq!(
        redact_url_queries("D3DCompile failed: error X3663"),
        "D3DCompile failed: error X3663"
    );
}
