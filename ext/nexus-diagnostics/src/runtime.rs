use crate::{Event, Record, redact};
use serde_json::{Value, json};
use std::io::{IsTerminal, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::OnceLock;

static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();

pub fn set_path(path: Option<PathBuf>) {
    let _ = PATH.set(path);
}

/// Forwards real mpv backend error/warning lines into the structured diagnostics pipeline
/// (sanitized by `redact`) so both the dev terminal and in-app inspector show the real cause.
pub fn dev_mpv_log(level: &str, prefix: &str, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let normalized = match level {
        "fatal" | "error" => "error",
        "warn" => "warn",
        _ => return,
    };
    let safe = redact::redact_text(trimmed);
    let event = Event::log("mpv", normalized, format!("[{prefix}] {safe}"))
        .with_code("mpv.backend_error")
        .with_error(safe)
        .with_location(format!("mpv/{prefix}"));
    crate::record(event);
}

fn use_ansi() -> bool {
    if std::env::var_os("NO_COLOR").is_some() {
        return false;
    }
    std::io::stderr().is_terminal()
}

fn format_clock_ms(at_ms: i64) -> String {
    let secs = (at_ms / 1000).rem_euclid(86_400);
    let ms = at_ms.rem_euclid(1000);
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}.{ms:03}")
}

fn compact_context(e: &Event) -> String {
    let mut parts = Vec::new();
    if let Some(status) = e.http {
        parts.push(format!("http={status}"));
    }
    if let Some(ms) = e.ms {
        parts.push(format!("ms={ms}"));
    }
    if e.count > 1 {
        parts.push(format!("count={}", e.count));
    }
    if let Some(Value::Object(map)) = &e.context {
        for (k, v) in map {
            let val = match v {
                Value::String(s) => format!("\"{}\"", redact::truncate_str(s, 80)),
                other => redact::truncate_str(&other.to_string(), 80),
            };
            parts.push(format!("{k}={val}"));
        }
    }
    parts.join(" ")
}

pub(crate) fn format_terminal(row: &Record, ansi: bool) -> String {
    let e = &row.event;
    let clock = format_clock_ms(row.at);
    let level_upper = match e.level.as_str() {
        "error" => "ERROR",
        "warn" => "WARN ",
        "recovered" => "OK   ",
        "debug" => "DEBUG",
        _ => "INFO ",
    };
    let (color, dim, reset) = if ansi {
        let c = match e.level.as_str() {
            "error" => "\x1b[1;31m",
            "warn" => "\x1b[1;33m",
            "recovered" => "\x1b[1;32m",
            "debug" => "\x1b[90m",
            _ => "\x1b[37m",
        };
        (c, "\x1b[90m", "\x1b[0m")
    } else {
        ("", "", "")
    };

    let summary = e.summary();
    let is_issue = matches!(e.level.as_str(), "error" | "warn");

    if !is_issue {
        let ctx = compact_context(e);
        if ctx.is_empty() {
            return format!(
                "{dim}{clock}{reset} {color}{level_upper}{reset} [{}] {summary}",
                e.module
            );
        }
        return format!(
            "{dim}{clock}{reset} {color}{level_upper}{reset} [{}] {summary} {dim}({ctx}){reset}",
            e.module
        );
    }

    // WARN / ERROR: auto-expand indented structured details for immediate dev clarity
    let mut lines = vec![format!(
        "{dim}{clock}{reset} {color}{level_upper} [{}] {summary}{reset}",
        e.module
    )];

    let mut details: Vec<(&str, String)> = Vec::new();
    let mut at_parts = Vec::new();
    if let Some(loc) = &e.location {
        at_parts.push(loc.clone());
    }
    let mut meta = Vec::new();
    if !e.code.is_empty() {
        meta.push(e.code.clone());
    }
    if e.sid > 0 {
        meta.push(format!("sid={}-{}", row.run, e.sid));
    }
    if !meta.is_empty() {
        at_parts.push(format!("({})", meta.join(" · ")));
    }
    if !at_parts.is_empty() {
        details.push(("at", at_parts.join(" ")));
    }
    if let Some(err) = &e.error
        && err != &summary
    {
        details.push(("cause", err.clone()));
    }
    let ctx = compact_context(e);
    if !ctx.is_empty() {
        details.push(("ctx", ctx));
    }
    if let Some(stack) = &e.stack {
        let compact_stack = stack
            .lines()
            .take(4)
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" → ");
        if !compact_stack.is_empty() {
            details.push(("stack", compact_stack));
        }
    }

    let total = details.len();
    for (idx, (label, val)) in details.into_iter().enumerate() {
        let branch = if idx + 1 == total { "└─" } else { "├─" };
        lines.push(format!("  {dim}{branch} {label:<5}:{reset} {val}"));
    }

    lines.join("\n")
}

pub(super) fn emit(row: &Record) {
    let e = &row.event;
    let target = match e.module.as_str() {
        "mpv" => "nexus::mpv",
        "progress" | "playback" => "nexus::playback",
        "auth" => "nexus::auth",
        "http" => "nexus::http",
        "library" | "cache" => "nexus::library",
        "trackers" => "nexus::trackers",
        "shaders" | "rife" => "nexus::video",
        "danmaku" => "nexus::danmaku",
        "js" => "nexus::js",
        _ => "nexus::app",
    };
    let priority = match e.level.as_str() {
        "error" => log::Level::Error,
        "warn" => log::Level::Warn,
        "debug" => log::Level::Debug,
        _ => log::Level::Info,
    };
    let formatted = format_terminal(row, use_ansi());
    log::log!(target: target, priority, "{formatted}");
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
        let rows: Vec<_> = raw
            .lines()
            .skip(usize::from(start > 0))
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .take(300)
            .map(redact::redact_text)
            .collect();
        Ok(json!({"state":"file","rows":rows,"size":size}).to_string())
    };
    read().unwrap_or_else(|err| {
        json!({"state": if err.kind() == std::io::ErrorKind::NotFound { "waiting" } else { "unavailable" }})
            .to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_info_single_line_and_error_expanded() {
        let info_rec = Record {
            event: Event::log("playback", "info", "DirectPlay ready")
                .with_context(json!({"ms": 38})),
            at: 54_609_008,
            elapsed: 100,
            seq: 1,
            run: "A1".into(),
        };
        let info_line = format_terminal(&info_rec, false);
        assert!(!info_line.contains('\n'));
        assert!(info_line.contains("INFO  [playback] DirectPlay ready"));

        let mut err_event = Event::log("mpv", "error", "Shader compile failed")
            .with_code("mpv.shader_error")
            .with_sid(4)
            .with_error("undeclared identifier 'HOOKED_tex'")
            .with_location("ext/nexus-mpv/src/playback.rs:390")
            .with_stack("at apply_shader (shaders.rs:142)\nat load (playback.rs:390)")
            .with_context(json!({"shader": "Anime4K.glsl"}));
        err_event.sanitize();
        let err_rec = Record {
            event: err_event,
            at: 54_724_218,
            elapsed: 200,
            seq: 2,
            run: "A1".into(),
        };
        let err_block = format_terminal(&err_rec, false);
        assert!(err_block.contains("ERROR [mpv] Shader compile failed"));
        assert!(
            err_block.contains(
                "├─ at   : ext/nexus-mpv/src/playback.rs:390 (mpv.shader_error · sid=A1-4)"
            )
        );
        assert!(err_block.contains("├─ cause: undeclared identifier 'HOOKED_tex'"));
        assert!(err_block.contains("├─ ctx  : shader=\"Anime4K.glsl\""));
        assert!(
            err_block
                .contains("└─ stack: at apply_shader (shaders.rs:142) → at load (playback.rs:390)")
        );
    }
}
