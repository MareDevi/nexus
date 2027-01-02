//! libmpv session logic shared by the native video surfaces.
use crate::mpv::{self, *};
use nexus_diagnostics::{Event, record};
#[cfg(target_os = "linux")]
use nsh_platform_linux::ComponentContext;
#[cfg(windows)]
use nsh_platform_windows::ComponentContext;
use serde_json::{Value as JsonValue, json};
use std::collections::HashMap;
use std::ffi::{CStr, c_int};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct SessionTag {
    pub diagnostic_id: u32,
    pub load_generation: u32,
    start: Duration,
}

#[derive(Clone, Debug)]
pub(crate) struct LoadRequest {
    pub diagnostic_id: u32,
    pub load_generation: u32,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub start_seconds: Option<f64>,
    pub audio_track: Option<i64>,
    pub subtitle_track: Option<String>,
    pub external_subtitles: Vec<ExternalSubtitle>,
    pub paused: bool,
}

impl LoadRequest {
    pub(crate) fn session_tag(&self) -> SessionTag {
        SessionTag {
            diagnostic_id: self.diagnostic_id,
            load_generation: self.load_generation,
            start: self
                .start_seconds
                .filter(|start| *start > 0.5)
                .and_then(|start| Duration::try_from_secs_f64(start).ok())
                .unwrap_or_default(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ExternalSubtitle {
    pub url: String,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub select: bool,
}

pub(crate) struct HandlePtr {
    pub raw: *mut mpv_handle,
    shaders: Mutex<Option<Vec<String>>>,
    rife_result: Mutex<(u64, bool)>,
    pub initial_shaders: Vec<String>,
    pub gate: Arc<crate::playback_gate::Gate>,
}
unsafe impl Send for HandlePtr {}
unsafe impl Sync for HandlePtr {}

impl HandlePtr {
    pub(crate) fn new(handle: *mut mpv_handle) -> Self {
        Self {
            raw: handle,
            shaders: Mutex::default(),
            rife_result: Mutex::default(),
            gate: Arc::default(),
            initial_shaders: Vec::new(),
        }
    }

    #[cfg(windows)]
    pub(crate) fn submitted(&self, ticket: u64) {
        if self.gate.submit(ticket) {
            unsafe { mpv_wakeup(self.raw) };
        }
    }

    // GTK must keep dispatching frame callbacks while mpv changes VO options.
    // Likewise the Windows control thread must be able to forward resizes.
    pub(crate) fn queue_shaders(&self, shaders: Vec<String>) {
        *self.shaders.lock().unwrap() = Some(shaders);
        unsafe { mpv_wakeup(self.raw) };
    }

    fn take_shaders(&self) -> Option<Vec<String>> {
        self.shaders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    // Arm after the property write. A very fast backend may already have
    // consumed mpv's automatic redraw, so request a fresh one without seeking
    // or changing the user's OSD text. This overlay is scoped to our client.
    pub(crate) fn redraw_after_switch(&self, generation: u64) {
        if self.gate.arm(generation) {
            self.request_redraw();
        }
    }

    fn request_redraw(&self) {
        let result =
            unsafe { mpv::run_command(self.raw, &["osd-overlay", "7922", "ass-events", ""]) };
        if let Err(err) = result {
            record(Event::log(
                "mpv",
                "warn",
                format!("Shader redraw failed: {err}"),
            ));
        }
    }

    fn apply_shaders(&self, shaders: &[String]) -> Result<String, String> {
        if shaders.is_empty() {
            // A missing shader directory must not prevent disabling shaders.
            unsafe { set_property_str(self.raw, "glsl-shaders", "")? };
            return Ok(String::new());
        }
        resolve_builtin_shaders_dir()
            .ok_or_else(|| "builtin shaders directory unavailable".to_string())
            .and_then(|dir| unsafe { apply_builtin_shaders(self.raw, &dir, shaders) })
    }

    #[cfg(test)]
    pub(crate) fn apply_pending_shaders(&self) -> Option<Result<String, String>> {
        self.take_shaders().map(|names| self.apply_shaders(&names))
    }
}

#[derive(Clone, Debug)]
pub(crate) struct PostLoadSelection {
    pub audio_track: Option<i64>,
    pub subtitle_track: Option<String>,
    pub external_subtitles: Vec<ExternalSubtitle>,
}

#[derive(Clone, Debug)]
struct PendingAfterLoad {
    tag: SessionTag,
    selection: PostLoadSelection,
}

/// Pending post-load track/subtitle selections bound to their load identity.
/// Unconsumed entries are discarded on replacement, failure, and END_FILE so a
/// delayed FILE_LOADED from an older playlist entry cannot consume new choices.
#[derive(Default, Debug)]
pub(crate) struct PendingAfterLoads {
    by_entry: HashMap<i64, PendingAfterLoad>,
    fallback: Option<PendingAfterLoad>,
}

impl PendingAfterLoads {
    fn clear_for_new_load(&mut self) {
        self.by_entry.clear();
        self.fallback = None;
    }

    fn stage(&mut self, entry_id: Option<i64>, tag: SessionTag, selection: PostLoadSelection) {
        let pending = PendingAfterLoad { tag, selection };
        match entry_id {
            Some(entry_id) => {
                self.fallback = None;
                self.by_entry.insert(entry_id, pending);
            }
            None => {
                self.fallback = Some(pending);
            }
        }
    }

    fn take(&mut self, entry_id: Option<i64>, tag: SessionTag) -> Option<PostLoadSelection> {
        if let Some(entry_id) = entry_id {
            if let Some(pending) = self.by_entry.get(&entry_id) {
                if pending.tag == tag {
                    return self
                        .by_entry
                        .remove(&entry_id)
                        .map(|pending| pending.selection);
                }
                // Entry ids can be reused after replacement; never hand a newer
                // tag's selection to a delayed event for an older load.
                return None;
            }
            if self
                .fallback
                .as_ref()
                .is_some_and(|pending| pending.tag == tag)
            {
                return self.fallback.take().map(|pending| pending.selection);
            }
            return None;
        }
        if self
            .fallback
            .as_ref()
            .is_some_and(|pending| pending.tag == tag)
        {
            return self.fallback.take().map(|pending| pending.selection);
        }
        None
    }

    fn remove_entry(&mut self, entry_id: i64, tag: SessionTag) {
        self.by_entry.remove(&entry_id);
        if self
            .fallback
            .as_ref()
            .is_some_and(|pending| pending.tag == tag)
        {
            self.fallback = None;
        }
    }
}

pub(crate) fn parse_shader_list(value: Option<&JsonValue>) -> Vec<String> {
    match value {
        Some(JsonValue::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_owned()))
            .filter(|s| !s.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

pub(crate) fn parse_load_request(args: &JsonValue) -> Option<LoadRequest> {
    let url = args.get("url")?.as_str()?.trim().to_owned();
    if url.is_empty() {
        return None;
    }
    let headers = args
        .get("headers")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let start_seconds = args.get("startSeconds").and_then(|v| v.as_f64());
    let audio_track = args.get("audioTrack").and_then(|v| v.as_i64());
    let subtitle_track = match args.get("subtitleTrack") {
        Some(JsonValue::String(s)) => Some(s.clone()),
        Some(JsonValue::Number(n)) => Some(n.to_string()),
        _ => None,
    };
    let paused = args
        .get("paused")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let external_subtitles = args
        .get("externalSubtitles")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let sub_url = item.get("url")?.as_str()?.to_owned();
                    Some(ExternalSubtitle {
                        url: sub_url,
                        title: item
                            .get("title")
                            .and_then(|v| v.as_str())
                            .map(str::to_owned),
                        lang: item.get("lang").and_then(|v| v.as_str()).map(str::to_owned),
                        select: item
                            .get("select")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Some(LoadRequest {
        diagnostic_id: args
            .get("diagnosticId")
            .and_then(JsonValue::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or_default(),
        load_generation: args
            .get("loadGeneration")
            .and_then(JsonValue::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .unwrap_or_default(),
        url,
        headers,
        start_seconds,
        audio_track,
        subtitle_track,
        external_subtitles,
        paused,
    })
}

#[cfg(test)]
mod shader_list_tests {
    use super::parse_shader_list;
    use serde_json::json;

    #[test]
    fn parse_shader_list_accepts_only_json_arrays_and_rejects_colon_strings() {
        assert_eq!(
            parse_shader_list(Some(&json!(["CfL_Prediction.glsl", "SSimDownscaler.glsl"]))),
            vec!["CfL_Prediction.glsl", "SSimDownscaler.glsl"]
        );
        assert!(
            parse_shader_list(Some(&json!("CfL_Prediction.glsl:SSimDownscaler.glsl"))).is_empty()
        );
        assert!(parse_shader_list(None).is_empty());
    }
}

pub(crate) const DEFAULT_CACHE_MAX_MB: u64 = 150;
pub(crate) const MIN_CACHE_MAX_MB: u64 = 32;
pub(crate) const MAX_CACHE_MAX_MB: u64 = 2048;

pub(crate) fn sanitize_cache_max_mb(value: Option<&JsonValue>) -> u64 {
    value
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_i64().and_then(|i| u64::try_from(i).ok()))
                .or_else(|| {
                    v.as_f64()
                        .filter(|f| f.is_finite() && *f > 0.0)
                        .map(|f| f.round() as u64)
                })
        })
        .map(|mb| mb.clamp(MIN_CACHE_MAX_MB, MAX_CACHE_MAX_MB))
        .unwrap_or(DEFAULT_CACHE_MAX_MB)
}

pub(crate) fn demuxer_cache_limits(max_mb: u64) -> (String, String) {
    let clamped = max_mb.clamp(MIN_CACHE_MAX_MB, MAX_CACHE_MAX_MB);
    let back_mb = (clamped / 3).clamp(16, 512);
    (format!("{clamped}MiB"), format!("{back_mb}MiB"))
}

pub(crate) fn parse_demuxer_cache_fw_bytes(raw: &str) -> Option<i64> {
    let parsed: JsonValue = serde_json::from_str(raw).ok()?;
    let extract = |key: &str| {
        parsed.get(key).and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_u64().and_then(|u| i64::try_from(u).ok()))
                .or_else(|| v.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
        })
    };
    let bytes = extract("fw-bytes").or_else(|| extract("total-bytes"))?;
    Some(bytes.max(0))
}

pub(crate) fn initialize_player(
    handle: *mut mpv_handle,
    hwdec: &str,
    cache_max_mb: u64,
    sub_fonts_dir: &str,
    mpv_config_dir: &str,
    initial_shaders: &[String],
    ctx: &ComponentContext,
) -> Result<bool, String> {
    let custom_conf = mpv::resolve_mpv_conf_in_dir(mpv_config_dir);
    let custom_conf = custom_conf.filter(|paths| paths.dir.is_dir());
    let is_external = custom_conf.is_some();
    let mut has_input_conf = false;
    let (max_bytes, max_back_bytes) = demuxer_cache_limits(cache_max_mb);

    unsafe {
        let _ = mpv::set_option_str(handle, "hwdec", hwdec);
        let _ = mpv::set_option_str(handle, "sub-ass", "yes");
        let _ = mpv::set_option_str(handle, "embeddedfonts", "yes");
        if !sub_fonts_dir.trim().is_empty() {
            let _ = mpv::set_option_str(handle, "sub-fonts-dir", sub_fonts_dir.trim());
        }
        let _ = mpv::set_option_str(handle, "keep-open", "yes");
        let _ = mpv::set_option_str(handle, "prefetch-playlist", "yes");
        let _ = mpv::set_option_str(handle, "audio-client-name", "Nexus");
        let _ = mpv::set_option_str(handle, "demuxer-max-bytes", &max_bytes);
        let _ = mpv::set_option_str(handle, "demuxer-max-back-bytes", &max_back_bytes);

        // When user selected a custom MPV config directory (e.g. ~/.config/mpv),
        // enable `config=yes` and set `config-dir` so libmpv loads `mpv.conf`,
        // `input.conf`, `script-opts/`, and resolves `~~/` shader/font paths there.
        if let Some(paths) = &custom_conf {
            let dir_str = paths.dir.to_string_lossy();
            let _ = mpv::set_option_str(handle, "config", "yes");
            let _ = mpv::set_option_str(handle, "config-dir", &dir_str);
            if paths.input_conf.is_file() {
                let input_str = paths.input_conf.to_string_lossy();
                let _ = mpv::set_option_str(handle, "input-conf", &input_str);
                has_input_conf = true;
            }
        } else {
            mpv::apply_builtin_quality_baseline(handle);
            mpv::configure_shader_cache(handle, if cfg!(windows) { "d3d11" } else { "opengl" });
        }
        let _ = mpv::set_option_str(handle, "vo", "libmpv");
        let _ = mpv::set_option_str(handle, "osc", "no");
        let _ = mpv::set_option_str(handle, "ytdl", "no");
        // Allow `show-text` feedback from user's input.conf (e.g. shader switching),
        // while keeping Nexus's own transport commands silent via `no-osd`.
        let _ = mpv::set_option_str(handle, "osd-level", if has_input_conf { "1" } else { "0" });
        mpv::configure_keyboard(handle, custom_conf.is_some());
    }

    let init_rc = unsafe { mpv::mpv_initialize(handle) };
    if init_rc < 0 {
        return Err(mpv::error_message(init_rc));
    }
    // Re-enforce embedded video output invariants after `mpv_initialize()` in case
    // `config=yes` loaded a user `mpv.conf` containing `vo=gpu-next` or `osc=yes`.
    unsafe {
        let _ = mpv::set_property_str(handle, "vo", "libmpv");
        let _ = mpv::set_property_str(handle, "osc", "no");
        let _ = mpv::set_property_str(handle, "osd-level", if has_input_conf { "1" } else { "0" });
        if !is_external && !initial_shaders.is_empty() {
            match mpv::resolve_builtin_shaders_dir() {
                Some(dir) => {
                    if let Err(err) = mpv::apply_builtin_shaders(handle, &dir, initial_shaders) {
                        ctx.emit(
                            "debug",
                            json!({ "kind": "initShaders", "ok": false, "error": err }),
                        );
                    }
                }
                None => {
                    ctx.emit(
                        "debug",
                        json!({ "kind": "initShaders", "ok": false, "error": "builtin shaders directory unavailable" }),
                    );
                }
            }
        }
    }
    Ok(is_external)
}

pub(crate) fn observe_playback(handle: *mut mpv_handle) {
    // Observe core playback and diagnostic properties
    unsafe {
        mpv::request_log_messages(handle, "warn");
        mpv::observe_property(handle, 1, "time-pos", MPV_FORMAT_DOUBLE);
        mpv::observe_property(handle, 2, "duration", MPV_FORMAT_DOUBLE);
        mpv::observe_property(handle, 3, "pause", MPV_FORMAT_FLAG);
        mpv::observe_property(handle, 4, "eof-reached", MPV_FORMAT_FLAG);
        mpv::observe_property(handle, 5, "paused-for-cache", MPV_FORMAT_FLAG);
        mpv::observe_property(handle, 6, "cache-buffering-state", MPV_FORMAT_INT64);
        mpv::observe_property(handle, 7, "volume", MPV_FORMAT_DOUBLE);
        mpv::observe_property(handle, 8, "mute", MPV_FORMAT_FLAG);
        mpv::observe_property(handle, 9, "speed", MPV_FORMAT_DOUBLE);
        mpv::observe_property(handle, 10, "demuxer-cache-duration", MPV_FORMAT_DOUBLE);
        mpv::observe_property(handle, 11, "track-list", MPV_FORMAT_NONE);
        mpv::observe_property(handle, 12, "hwdec-current", MPV_FORMAT_STRING);
        mpv::observe_property(handle, 13, "frame-drop-count", MPV_FORMAT_INT64);
    }
}

pub(crate) fn playback_command(client: &HandlePtr, name: &str, args: &JsonValue) {
    let h = client.raw;
    if matches!(name, "setPaused" | "togglePause") {
        let mut gate = client.gate.lock();
        if gate.started.is_some() {
            gate.user_paused = if name == "togglePause" {
                !gate.user_paused
            } else {
                args.get("paused")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false)
            };
            unsafe { mpv_wakeup(h) };
            return;
        }
    }
    match name {
        "setPaused" => {
            let paused = args
                .get("paused")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let _ = unsafe { mpv::set_property_str(h, "pause", if paused { "yes" } else { "no" }) };
        }
        "togglePause" => {
            let _ = unsafe { mpv::run_command(h, &["no-osd", "cycle", "pause"]) };
        }
        "seek" => {
            if let Some(sec) = args.get("seconds").and_then(|v| v.as_f64()) {
                let s = format!("{:.3}", sec.max(0.0));
                let _ = unsafe { mpv::run_command(h, &["no-osd", "seek", &s, "absolute"]) };
            }
        }
        "seekRelative" => {
            if let Some(delta) = args.get("seconds").and_then(|v| v.as_f64()) {
                let s = format!("{:.3}", delta);
                let _ = unsafe { mpv::run_command(h, &["no-osd", "seek", &s, "relative"]) };
            }
        }
        "setVolume" => {
            if let Some(vol) = args.get("volume").and_then(|v| v.as_f64()) {
                let clamped = vol.clamp(0.0, 150.0);
                let s = format!("{:.1}", clamped);
                let _ = unsafe { mpv::set_property_str(h, "volume", &s) };
            }
        }
        "setMute" => {
            let muted = args.get("muted").and_then(|v| v.as_bool()).unwrap_or(false);
            let _ = unsafe { mpv::set_property_str(h, "mute", if muted { "yes" } else { "no" }) };
        }
        "setSpeed" => {
            if let Some(speed) = args.get("speed").and_then(|v| v.as_f64()) {
                let clamped = speed.clamp(0.25, 4.0);
                let s = format!("{:.2}", clamped);
                let _ = unsafe { mpv::set_property_str(h, "speed", &s) };
            }
        }
        "setAudioTrack" => {
            if let Some(id) = args.get("id").and_then(|v| v.as_i64()) {
                let s = id.to_string();
                let _ = unsafe { mpv::set_property_str(h, "aid", &s) };
            }
        }
        "setSubtitleTrack" => {
            let val = match args.get("id") {
                Some(JsonValue::String(s)) => s.clone(),
                Some(JsonValue::Number(n)) => n.to_string(),
                _ => "no".to_owned(),
            };
            let _ = unsafe { mpv::set_property_str(h, "sid", &val) };
        }
        "addSubtitle" => {
            if let Some(url) = args.get("url").and_then(|v| v.as_str()) {
                let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let lang = args.get("lang").and_then(|v| v.as_str()).unwrap_or("");
                let _ = unsafe {
                    mpv::run_command(h, &["no-osd", "sub-add", url, "select", title, lang])
                };
            }
        }
        "keypress" => {
            if let Some(key) = args.get("key").and_then(|v| v.as_str())
                && !key.trim().is_empty()
            {
                let _ = unsafe { mpv::run_command(h, &["keypress", key.trim()]) };
            }
        }
        "preloadNext" => {
            if let Some(url) = args.get("url").and_then(|v| v.as_str())
                && !url.trim().is_empty()
            {
                clear_trailing_playlist(h);
                let _ = unsafe { mpv::run_command(h, &["loadfile", url.trim(), "append"]) };
            }
        }
        "clearPreload" => {
            clear_trailing_playlist(h);
        }
        "setRife" => {
            let result = unsafe { mpv::apply_rife_command(h, args) };
            let request = args["requestId"].as_u64().unwrap_or_default();
            if let Err(err) = &result {
                // Removing a previous filter and restoring hwdec cannot wait for a stats tick.
                let _ = unsafe { mpv::apply_rife_command(h, &json!({ "tier": "native-smooth" })) };
                record(
                    Event::log("rife", "error", format!("应用补帧失败: {err}"))
                        .with_code("rife.apply_failed"),
                );
            }
            *client.rife_result.lock().unwrap() = (request, result.is_ok());
        }
        "stop" => {
            client.gate.cancel(None);
            let _ = unsafe { mpv::run_command(h, &["stop"]) };
        }
        _ => {}
    }
}

fn clear_trailing_playlist(h: *mut mpv_handle) {
    let count: i64 = unsafe { mpv::get_property_str(h, "playlist-count") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let pos: i64 = unsafe { mpv::get_property_str(h, "playlist-pos") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if count <= pos + 1 {
        return;
    }
    for idx in (pos + 1..count).rev() {
        let idx_str = idx.to_string();
        let _ = unsafe { mpv::run_command(h, &["playlist-remove", &idx_str]) };
    }
}
pub(crate) fn apply_load_request_raw(
    client: &HandlePtr,
    pending_after_load: &Arc<Mutex<PendingAfterLoads>>,
    sessions: &Arc<Mutex<HashMap<i64, SessionTag>>>,
    req: &LoadRequest,
    ctx: &ComponentContext,
) {
    let handle = client.raw;
    let _ = unsafe { mpv::set_http_header_fields(handle, &req.headers) };

    // A new load replaces the previous one; old pending selections must not
    // leak into the replacement even if the new load fails.
    if let Ok(mut pending) = pending_after_load.lock() {
        pending.clear_for_new_load();
    }

    if let Some(start) = req.start_seconds
        && start > 0.5
    {
        let start_str = format!("{start:.3}");
        let _ = unsafe { mpv::set_property_str(handle, "start", &start_str) };
    } else {
        let _ = unsafe { mpv::set_property_str(handle, "start", "none") };
    }

    let tag = req.session_tag();
    client.gate.cancel(None);
    if let Err(err) = unsafe { mpv::set_property_str(handle, "pause", "yes") } {
        client.gate.cancel(Some(tag));
        ctx.emit("error", error_payload("loadFailed", &err, tag));
        return;
    }

    // START_FILE can arrive before the command returns. Associate the playlist
    // entry and its post-load selection while the consumer waits, so a late
    // END_FILE keeps the old tag and FILE_LOADED only sees its own entry.
    let mut sessions_guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    client.gate.begin(tag, req.paused);
    record(Event::new("mpv.load", tag.diagnostic_id).with_message("mpv 开始加载媒体"));
    if let Err(err) = unsafe { mpv::run_command(handle, &["loadfile", &req.url, "replace"]) } {
        record(
            Event::new("mpv.error", tag.diagnostic_id)
                .with_message("mpv loadfile 执行失败")
                .with_error(&err)
                .with_location(concat!(file!(), ":", line!()))
                .with_context(json!({ "url": &req.url })),
        );
        drop(sessions_guard);
        client.gate.cancel(Some(tag));
        ctx.emit("error", error_payload("loadFailed", &err, tag));
    } else {
        let entry_id = unsafe { mpv::get_property_str(handle, "playlist/0/id") }
            .and_then(|id| id.parse::<i64>().ok());
        if let Ok(mut pending) = pending_after_load.lock() {
            pending.stage(
                entry_id,
                tag,
                PostLoadSelection {
                    audio_track: req.audio_track,
                    subtitle_track: req.subtitle_track.clone(),
                    external_subtitles: req.external_subtitles.clone(),
                },
            );
        }
        if let Some(id) = entry_id {
            sessions_guard.insert(id, tag);
        }
    }
}

#[derive(Default)]
struct PlaybackSnapshot {
    internal_hold: bool,
    switching_shaders: bool,
    render_generation: u64,
    position: f64,
    duration: f64,
    paused: bool,
    playing: bool,
    eof: bool,
    buffering: bool,
    buffer_percent: i64,
    cache_duration: f64,
    volume: f64,
    muted: bool,
    speed: f64,
}

#[derive(Default)]
struct PlaybackStats {
    video_codec: String,
    width: i64,
    height: i64,
    fps: f64,
    hwdec: String,
    dropped_frames: i64,
    audio_codec: String,
    cache_bytes: i64,
}

#[cfg(target_os = "linux")]
use crate::platform::linux::output::OutputTracker;

#[cfg(not(target_os = "linux"))]
pub(crate) fn run_mpv_event_loop(
    handle: Arc<HandlePtr>,
    alive: Arc<AtomicBool>,
    ctx: ComponentContext,
    pending_after_load: Arc<Mutex<PendingAfterLoads>>,
    sessions: Arc<Mutex<HashMap<i64, SessionTag>>>,
) {
    run_mpv_event_loop_inner(handle, alive, ctx, pending_after_load, sessions);
}

#[cfg(target_os = "linux")]
pub(crate) fn run_mpv_event_loop(
    handle: Arc<HandlePtr>,
    alive: Arc<AtomicBool>,
    ctx: ComponentContext,
    pending_after_load: Arc<Mutex<PendingAfterLoads>>,
    sessions: Arc<Mutex<HashMap<i64, SessionTag>>>,
    output: OutputTracker,
) {
    run_mpv_event_loop_inner(handle, alive, ctx, pending_after_load, sessions, output);
}

fn shader_failure(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "shader compilation failed",
        "failed to compile shader",
        "failed to compile fragment",
        "failed to compile compute",
        "failed to compile vertex",
        "shader failed to compile",
    ]
    .iter()
    .any(|pattern| lower.contains(pattern))
}

fn run_mpv_event_loop_inner(
    handle: Arc<HandlePtr>,
    alive: Arc<AtomicBool>,
    ctx: ComponentContext,
    pending_after_load: Arc<Mutex<PendingAfterLoads>>,
    sessions: Arc<Mutex<HashMap<i64, SessionTag>>>,
    #[cfg(target_os = "linux")] mut output: OutputTracker,
) {
    let mut state = PlaybackSnapshot {
        volume: 100.0,
        speed: 1.0,
        ..PlaybackSnapshot::default()
    };
    let mut last_state_emit = Instant::now() - Duration::from_secs(1);
    let mut last_stats_emit = Instant::now() - Duration::from_secs(2);
    #[cfg(target_os = "linux")]
    let mut last_output_emit = Instant::now() - Duration::from_secs(1);
    let mut state_dirty = false;

    let mut current = None;
    let mut current_tag = SessionTag::default();
    let mut loaded = false;
    let mut initial_position = None;
    let mut buffering_since = None;
    let mut active_shaders = if unsafe { get_property_str(handle.raw, "glsl-shaders") }
        .is_some_and(|list| !list.is_empty())
    {
        handle.initial_shaders.clone()
    } else {
        Vec::new()
    };
    let mut last_good = Vec::new();
    let mut fallback = None;
    while alive.load(Ordering::Relaxed) {
        let requested = handle.take_shaders().or_else(|| fallback.take());
        if let Some(shaders) = requested {
            fallback = None;
            if shaders == active_shaders {
                continue;
            }
            // Validate before arming a wait. Rejected paths never cause a redraw.
            if !shaders.is_empty()
                && !resolve_builtin_shaders_dir()
                    .is_some_and(|dir| resolve_builtin_shader_paths(&dir, &shaders).is_ok())
            {
                ctx.emit(
                    "debug",
                    json!({"kind":"setShaders","ok":false,"error":"Invalid shader paths"}),
                );
                continue;
            }
            let mut switch_generation = None;
            let video = loaded && {
                let gate = handle.gate.lock();
                gate.tag == current_tag && !gate.audio_only
            };
            if video {
                let paused =
                    unsafe { get_property_str(handle.raw, "pause") }.is_some_and(|p| p == "yes");
                if let Err(err) = unsafe { set_property_str(handle.raw, "pause", "yes") } {
                    ctx.emit("debug", json!({"kind":"setShaders","ok":false,"error":err}));
                    continue;
                }
                if let Some(generation) = handle.gate.switch(current_tag, paused) {
                    state.internal_hold = true;
                    state.switching_shaders = true;
                    switch_generation = Some(generation);
                    state.render_generation = generation;
                    state.playing = false;
                    initial_position = None;
                    emit_state(&state, current_tag, &ctx);
                }
            }
            let result = handle.apply_shaders(&shaders);
            if result.is_ok() {
                active_shaders = shaders;
            }
            if let Some(generation) = switch_generation {
                handle.redraw_after_switch(generation);
            }
            if result.is_ok() && !active_shaders.is_empty() {
                record(
                    Event::new("mpv.shader_applied", current_tag.diagnostic_id)
                        .with_context(json!({"shaders": active_shaders})),
                );
            }
            ctx.emit(
                "debug",
                match result {
                    Ok(list) => json!({"kind":"setShaders","ok":true,"glslShaders":list}),
                    Err(err) => json!({"kind":"setShaders","ok":false,"error":err}),
                },
            );
        }
        // GTK snapshots publish via atomics only, without retaining an mpv handle.
        let timeout = if cfg!(target_os = "linux") && state.internal_hold {
            0.016
        } else {
            0.2
        };
        let ev_ptr = unsafe { mpv::mpv_wait_event(handle.raw, timeout) };
        if ev_ptr.is_null() {
            continue;
        }
        let ev = unsafe { &*ev_ptr };

        match ev.event_id {
            MPV_EVENT_SHUTDOWN => break,
            MPV_EVENT_NONE => {}
            MPV_EVENT_LOG_MESSAGE if !ev.data.is_null() => {
                let msg = unsafe { &*(ev.data as *const mpv_event_log_message) };
                if !msg.level.is_null() {
                    let level = unsafe { CStr::from_ptr(msg.level) }.to_string_lossy();
                    let is_err = matches!(level.as_ref(), "error" | "fatal");
                    if !msg.text.is_null() {
                        let prefix = if msg.prefix.is_null() {
                            std::borrow::Cow::Borrowed("mpv")
                        } else {
                            unsafe { CStr::from_ptr(msg.prefix) }.to_string_lossy()
                        };
                        let is_render_warn = level.as_ref() == "warn"
                            && (prefix.starts_with("vo")
                                || prefix.contains("gpu")
                                || prefix.contains("d3d11")
                                || prefix.contains("libmpv"));
                        if is_err || is_render_warn {
                            let text = unsafe { CStr::from_ptr(msg.text) }.to_string_lossy();
                            let trimmed = text.trim();
                            if is_err
                                && loaded
                                && !active_shaders.is_empty()
                                && (prefix.starts_with("vo") || prefix.contains("gpu"))
                                && shader_failure(trimmed)
                            {
                                fallback = Some(if active_shaders == last_good {
                                    Vec::new()
                                } else {
                                    std::mem::take(&mut last_good)
                                });
                                ctx.emit(
                                    "debug",
                                    json!({"kind":"setShaders","ok":false,"error":trimmed}),
                                );
                            }
                            if !trimmed.is_empty() {
                                let lvl = if is_err { "error" } else { "warn" };
                                record(
                                    Event::log("mpv", lvl, format!("[{prefix}] {trimmed}"))
                                        .with_code("mpv.backend_error")
                                        .with_sid(current_tag.diagnostic_id)
                                        .with_error(trimmed)
                                        .with_location(format!("mpv/{prefix}")),
                                );
                            }
                        }
                    } else if is_err {
                        record(
                            Event::new("mpv.backend_error", current_tag.diagnostic_id)
                                .with_level("error")
                                .with_message("mpv 后端报告错误（无正文）")
                                .with_location(concat!(file!(), ":", line!())),
                        );
                    }
                }
            }
            mpv::MPV_EVENT_START_FILE if !ev.data.is_null() => {
                // mpv_event_start_file contains a single int64 playlist_entry_id.
                let id = unsafe { *ev.data.cast::<i64>() };
                current = Some(id);
                state.duration = 0.0;
                state.buffering = false;
                state.playing = false;
                state.eof = false;
                state.cache_duration = 0.0;
                state.buffer_percent = 0;
                state_dirty = false;
                current_tag = sessions
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&id).copied())
                    .unwrap_or_default();
                // Duration and pause events can publish a snapshot before the first time-pos.
                state.position = current_tag.start.as_secs_f64();
                let gate = handle.gate.lock();
                state.switching_shaders = false;
                state.internal_hold = gate.tag == current_tag && gate.started.is_some();
                state.render_generation = gate.generation;
                if state.internal_hold {
                    state.paused = gate.user_paused;
                    drop(gate);
                    emit_state(&state, current_tag, &ctx);
                    last_state_emit = Instant::now();
                }
                loaded = false;
                initial_position = None;
                buffering_since = None;
                #[cfg(target_os = "linux")]
                output.reset();
            }
            MPV_EVENT_FILE_LOADED => {
                loaded = true;
                if state.internal_hold {
                    handle.gate.arm(state.render_generation);
                }
                record(Event::new("mpv.loaded", current_tag.diagnostic_id));
                let selection = pending_after_load
                    .lock()
                    .ok()
                    .and_then(|mut pending| pending.take(current, current_tag));
                if let Some(sel) = selection {
                    if let Some(aid) = sel.audio_track {
                        let s = aid.to_string();
                        let _ = unsafe { mpv::set_property_str(handle.raw, "aid", &s) };
                    }
                    if let Some(sid) = sel.subtitle_track {
                        let _ = unsafe { mpv::set_property_str(handle.raw, "sid", &sid) };
                    }
                    for sub in sel.external_subtitles {
                        let flag = if sub.select { "select" } else { "auto" };
                        let title = sub.title.as_deref().unwrap_or("");
                        let lang = sub.lang.as_deref().unwrap_or("");
                        let _ = unsafe {
                            mpv::run_command(handle.raw, &["sub-add", &sub.url, flag, title, lang])
                        };
                    }
                }
                let audio_only = emit_tracks(handle.raw, current_tag, &ctx);
                {
                    let mut gate = handle.gate.lock();
                    if gate.tag == current_tag {
                        gate.audio_only = audio_only;
                    }
                }
                emit_stats(&handle, current_tag, &ctx);
                #[cfg(target_os = "linux")]
                {
                    output.refresh(handle.raw, current_tag, loaded, &ctx);
                    last_output_emit = Instant::now();
                }
                state_dirty = true;
            }
            MPV_EVENT_SEEK if loaded && state.internal_hold => {
                let mut gate = handle.gate.lock();
                if gate.tag == current_tag {
                    gate.restarted = false;
                }
            }
            MPV_EVENT_PLAYBACK_RESTART if loaded => {
                let mut gate = handle.gate.lock();
                if gate.tag == current_tag {
                    gate.restarted = true;
                    // A short file may have rendered before FILE_LOADED was dequeued.
                    if gate.started.is_some()
                        && !gate.audio_only
                        && !handle.gate.is_submitted(gate.generation)
                    {
                        drop(gate);
                        handle.request_redraw();
                    }
                }
            }
            MPV_EVENT_END_FILE => {
                if !ev.data.is_null() {
                    let end = unsafe { &*(ev.data as *const mpv_event_end_file) };
                    let ended = sessions
                        .lock()
                        .ok()
                        .and_then(|mut map| map.remove(&end.playlist_entry_id))
                        .unwrap_or_default();
                    if let Ok(mut pending) = pending_after_load.lock() {
                        pending.remove_entry(end.playlist_entry_id, ended);
                    }
                    if end.error < 0 {
                        let detail = mpv::error_message(end.error);
                        record(
                            Event::new("mpv.error", ended.diagnostic_id)
                                .with_message(format!("mpv 播放中断: {detail}"))
                                .with_error(&detail)
                                .with_location(concat!(file!(), ":", line!()))
                                .with_context(json!({ "mpvErrorCode": end.error })),
                        );
                        ctx.emit(
                            "error",
                            error_payload("playbackInterrupted", &detail, ended),
                        );
                    } else {
                        record(Event::new("mpv.end", ended.diagnostic_id));
                    }
                    if current == Some(end.playlist_entry_id) {
                        handle.gate.cancel(Some(ended));
                        state.internal_hold = false;
                        state_dirty = false;
                        loaded = false;
                        state.playing = false;
                        current_tag = SessionTag::default();
                        #[cfg(target_os = "linux")]
                        output.reset();
                    }
                }
            }
            MPV_EVENT_PROPERTY_CHANGE => {
                if ev.data.is_null() {
                    continue;
                }
                let prop = unsafe { &*(ev.data as *const mpv_event_property) };
                if prop.name.is_null() {
                    continue;
                }
                let name = unsafe { CStr::from_ptr(prop.name) }.to_string_lossy();
                let mut immediate = false;

                match name.as_ref() {
                    "time-pos" if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
                        state.position = unsafe { *(prop.data as *const f64) }.max(0.0);
                        if loaded
                            && !state.internal_hold
                            && !state.playing
                            && !state.paused
                            && !state.buffering
                        {
                            let first = initial_position.get_or_insert(state.position);
                            if state.position > *first {
                                state.playing = true;
                                immediate = true;
                                record(Event::new("mpv.started", current_tag.diagnostic_id));
                            }
                        }
                        state_dirty = true;
                    }
                    "duration" if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
                        state.duration = unsafe { *(prop.data as *const f64) }.max(0.0);
                        state_dirty = true;
                        immediate = true;
                    }
                    "pause" if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
                        let paused = unsafe { *(prop.data as *const c_int) } != 0;
                        if state.internal_hold {
                            if !paused && handle.gate.ticket() != 0 {
                                let _ = unsafe { set_property_str(handle.raw, "pause", "yes") };
                            }
                        } else {
                            state.paused = paused;
                        }
                        state_dirty = true;
                        immediate = true;
                    }
                    "eof-reached" if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
                        state.eof = unsafe { *(prop.data as *const c_int) } != 0;
                        state_dirty = true;
                        immediate = true;
                    }
                    "paused-for-cache"
                        if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() =>
                    {
                        state.buffering = unsafe { *(prop.data as *const c_int) } != 0;
                        if loaded && state.buffering && buffering_since.is_none() {
                            buffering_since = Some(Instant::now());
                            record(Event::new("mpv.buffer", current_tag.diagnostic_id));
                        } else if !state.buffering
                            && let Some(start) = buffering_since.take()
                        {
                            let mut event = Event::new("mpv.resume", current_tag.diagnostic_id);
                            event.ms = Some(start.elapsed().as_millis() as u32);
                            record(event);
                        }
                        state_dirty = true;
                        immediate = true;
                    }
                    "cache-buffering-state"
                        if prop.format == MPV_FORMAT_INT64 && !prop.data.is_null() =>
                    {
                        state.buffer_percent = unsafe { *(prop.data as *const i64) }.clamp(0, 100);
                        state_dirty = true;
                    }
                    "demuxer-cache-duration"
                        if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() =>
                    {
                        state.cache_duration = unsafe { *(prop.data as *const f64) }.max(0.0);
                        state_dirty = true;
                    }
                    "volume" if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
                        state.volume = unsafe { *(prop.data as *const f64) }.clamp(0.0, 150.0);
                        state_dirty = true;
                        immediate = true;
                    }
                    "mute" if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
                        state.muted = unsafe { *(prop.data as *const c_int) } != 0;
                        state_dirty = true;
                        immediate = true;
                    }
                    "speed" if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
                        state.speed = unsafe { *(prop.data as *const f64) };
                        state_dirty = true;
                        immediate = true;
                    }
                    "track-list" => {
                        emit_tracks(handle.raw, current_tag, &ctx);
                    }
                    "hwdec-current" | "frame-drop-count"
                        if last_stats_emit.elapsed() >= Duration::from_millis(800) =>
                    {
                        emit_stats(&handle, current_tag, &ctx);
                        last_stats_emit = Instant::now();
                    }
                    _ => {}
                }

                if state_dirty
                    && (immediate || last_state_emit.elapsed() >= Duration::from_millis(200))
                {
                    emit_state(&state, current_tag, &ctx);
                    last_state_emit = Instant::now();
                    state_dirty = false;
                }
            }
            _ => {}
        }

        if state.internal_hold && alive.load(Ordering::Acquire) {
            let mut gate = handle.gate.lock();
            if gate.tag == current_tag
                && let Some(start) = gate.started
            {
                if state.paused != gate.user_paused {
                    state.paused = gate.user_paused;
                    state_dirty = true;
                }
                if handle.gate.failed(&gate) {
                    if !active_shaders.is_empty() {
                        fallback = Some(Vec::new());
                        ctx.emit("debug", json!({"kind":"setShaders","ok":false}));
                    } else {
                        drop(gate);
                        handle.gate.cancel(Some(current_tag));
                        ctx.emit(
                            "error",
                            error_payload(
                                "renderContextFailed",
                                "Video frame submission failed",
                                current_tag,
                            ),
                        );
                    }
                    continue;
                }
                if !gate.warned && start.elapsed() >= Duration::from_secs(30) {
                    gate.warned = true;
                    record(
                        Event::new("mpv.render_slow", current_tag.diagnostic_id)
                            .with_level("warn")
                            .with_message("Waiting for video presentation"),
                    );
                }
                if loaded
                    && fallback.is_none()
                    && handle
                        .shaders
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .is_none()
                    && handle.gate.release(&mut gate, current_tag)
                {
                    state.switching_shaders = false;
                    last_good.clone_from(&active_shaders);
                    state.internal_hold = false;
                    let elapsed = start.elapsed().as_millis();
                    record(
                        Event::new("mpv.gate_released", current_tag.diagnostic_id).with_context(
                            json!({"elapsedMs": elapsed, "audioOnly": gate.audio_only,
                            "renderGeneration": gate.generation}),
                        ),
                    );
                    if !state.paused
                        && let Err(err) = unsafe { set_property_str(handle.raw, "pause", "no") }
                    {
                        state.paused = true;
                        ctx.emit(
                            "error",
                            error_payload("playbackInterrupted", &err, current_tag),
                        );
                    }
                    drop(gate);
                    emit_state(&state, current_tag, &ctx);
                    last_state_emit = Instant::now();
                    state_dirty = false;
                }
            }
        }
        if state_dirty && last_state_emit.elapsed() >= Duration::from_millis(250) {
            emit_state(&state, current_tag, &ctx);
            last_state_emit = Instant::now();
            state_dirty = false;
        }
        if last_stats_emit.elapsed() >= Duration::from_secs(1) && state.duration > 0.0 {
            emit_stats(&handle, current_tag, &ctx);
            last_stats_emit = Instant::now();
        }
        #[cfg(target_os = "linux")]
        if loaded && last_output_emit.elapsed() >= Duration::from_millis(500) {
            output.refresh(handle.raw, current_tag, loaded, &ctx);
            last_output_emit = Instant::now();
        }
    }
}

fn state_payload(state: &PlaybackSnapshot, tag: SessionTag) -> JsonValue {
    json!({
        "diagnosticId": tag.diagnostic_id,
        "loadGeneration": tag.load_generation,
        "position": state.position,
        "duration": state.duration,
        "paused": state.paused,
        "internalHold": state.internal_hold,
        "videoPhase": if state.switching_shaders { "switchingShaders" }
            else if state.internal_hold { "waitingForFrame" } else { "ready" },
        "renderGeneration": state.render_generation,
        "playing": state.playing,
        "eof": state.eof,
        "buffering": state.buffering,
        "bufferPercent": state.buffer_percent,
        "cacheDuration": state.cache_duration,
        "volume": state.volume,
        "muted": state.muted,
        "speed": state.speed,
    })
}

fn tracks_payload(tracks: Vec<JsonValue>, tag: SessionTag) -> JsonValue {
    json!({
        "diagnosticId": tag.diagnostic_id,
        "loadGeneration": tag.load_generation,
        "tracks": tracks,
    })
}

fn stats_payload(stats: &PlaybackStats, tag: SessionTag) -> JsonValue {
    json!({
        "diagnosticId": tag.diagnostic_id,
        "loadGeneration": tag.load_generation,
        "videoCodec": stats.video_codec,
        "width": stats.width,
        "height": stats.height,
        "fps": stats.fps,
        "hwdec": stats.hwdec,
        "droppedFrames": stats.dropped_frames,
        "audioCodec": stats.audio_codec,
        "cacheBytes": stats.cache_bytes,
    })
}

fn error_payload(code: &str, detail: &str, tag: SessionTag) -> JsonValue {
    json!({
        "diagnosticId": tag.diagnostic_id,
        "loadGeneration": tag.load_generation,
        "code": code,
        "detail": detail,
    })
}

fn emit_state(state: &PlaybackSnapshot, tag: SessionTag, ctx: &ComponentContext) {
    ctx.emit("state", state_payload(state, tag));
}

fn emit_tracks(handle: *mut mpv_handle, tag: SessionTag, ctx: &ComponentContext) -> bool {
    let mut video = false;
    let mut audio = false;
    let count: usize = unsafe { mpv::get_property_str(handle, "track-list/count") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let mut tracks = Vec::with_capacity(count);
    for i in 0..count {
        let kind = unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/type")) }
            .unwrap_or_default();
        video |= kind == "video";
        audio |= kind == "audio";
        if kind != "audio" && kind != "sub" {
            continue;
        }
        let id: i64 = unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/id")) }
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let title = unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/title")) };
        let lang = unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/lang")) };
        let codec = unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/codec")) };
        let selected =
            unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/selected")) }
                .as_deref()
                == Some("yes");
        let external =
            unsafe { mpv::get_property_str(handle, &format!("track-list/{i}/external")) }
                .as_deref()
                == Some("yes");

        tracks.push(json!({
            "id": id,
            "type": kind,
            "title": title,
            "lang": lang,
            "codec": codec,
            "selected": selected,
            "external": external,
        }));
    }

    ctx.emit("tracks", tracks_payload(tracks, tag));
    audio && !video
}

fn emit_stats(client: &HandlePtr, tag: SessionTag, ctx: &ComponentContext) {
    let handle = client.raw;
    let (request, applied) = *client.rife_result.lock().unwrap();
    let source_fps = unsafe { mpv::get_property_str(handle, "container-fps") }
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or_default();
    let output_fps = unsafe { mpv::get_property_str(handle, "estimated-vf-fps") }
        .and_then(|s| s.parse::<f64>().ok());
    let stats = PlaybackStats {
        video_codec: unsafe { mpv::get_property_str(handle, "video-format") }
            .or_else(|| unsafe { mpv::get_property_str(handle, "video-codec") })
            .unwrap_or_default(),
        width: unsafe { mpv::get_property_str(handle, "video-params/w") }
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        height: unsafe { mpv::get_property_str(handle, "video-params/h") }
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        fps: output_fps.unwrap_or(source_fps),
        hwdec: unsafe { mpv::get_property_str(handle, "hwdec-current") }
            .filter(|s| !s.is_empty() && s != "no")
            .unwrap_or_else(|| "software".to_owned()),
        dropped_frames: unsafe { mpv::get_property_str(handle, "frame-drop-count") }
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        audio_codec: unsafe { mpv::get_property_str(handle, "audio-codec-name") }
            .unwrap_or_default(),
        cache_bytes: unsafe { mpv::get_property_str(handle, "demuxer-cache-state") }
            .as_deref()
            .and_then(parse_demuxer_cache_fw_bytes)
            .unwrap_or(0),
    };

    let mut payload = stats_payload(&stats, tag);
    payload["rifeRequestId"] = json!(request);
    payload["rifeApplied"] = json!(applied);
    payload["sourceFps"] = json!(source_fps);
    payload["outputFps"] = json!(output_fps);
    ctx.emit("stats", payload);
}

#[cfg(test)]
mod load_tests {
    use super::*;
    #[test]
    fn load_preserves_session_headers_and_initial_track_selection() {
        let request = parse_load_request(&json!({
            "url": " https://example.test/video ", "diagnosticId": 42, "loadGeneration": 7,
            "headers": {"Authorization": "A, B"}, "startSeconds": 2.5,
            "audioTrack": 3, "subtitleTrack": 4, "paused": true,
            "externalSubtitles": [{"url":"sub.srt", "select":true}]
        }))
        .unwrap();
        assert_eq!(request.url, "https://example.test/video");
        assert_eq!(request.diagnostic_id, 42);
        assert_eq!(request.load_generation, 7);
        assert_eq!(
            request.session_tag(),
            SessionTag {
                diagnostic_id: 42,
                load_generation: 7,
                start: Duration::from_millis(2500),
            }
        );
        assert_eq!(request.headers, [("Authorization".into(), "A, B".into())]);
        assert_eq!(request.start_seconds, Some(2.5));
        assert_eq!(request.audio_track, Some(3));
        assert_eq!(request.subtitle_track.as_deref(), Some("4"));
        assert!(request.external_subtitles[0].select && request.paused);
        assert!(parse_load_request(&json!({"url": "  "})).is_none());
    }

    #[test]
    fn only_shader_compile_errors_trigger_fallback() {
        assert!(shader_failure("Failed to compile fragment shader"));
        assert!(!shader_failure("Using shader cache"));
        assert!(!shader_failure("Failed to open subtitle stream"));
    }

    #[test]
    fn load_defaults_session_tag_fields_to_zero_when_omitted() {
        let request = parse_load_request(&json!({
            "url": "https://example.test/default.mkv"
        }))
        .unwrap();
        assert_eq!(request.diagnostic_id, 0);
        assert_eq!(request.load_generation, 0);
        assert_eq!(request.session_tag(), SessionTag::default());
    }

    #[test]
    fn payload_helpers_include_diagnostic_id_and_load_generation() {
        let tag = SessionTag {
            diagnostic_id: 19,
            load_generation: 3,
            ..SessionTag::default()
        };

        let state = state_payload(
            &PlaybackSnapshot {
                position: 12.5,
                duration: 120.0,
                playing: true,
                volume: 100.0,
                speed: 1.0,
                ..PlaybackSnapshot::default()
            },
            tag,
        );
        assert_eq!(state["diagnosticId"], 19);
        assert_eq!(state["loadGeneration"], 3);
        assert_eq!(state["playing"], true);

        let tracks = tracks_payload(vec![json!({ "id": 1, "type": "audio" })], tag);
        assert_eq!(tracks["diagnosticId"], 19);
        assert_eq!(tracks["loadGeneration"], 3);
        assert_eq!(tracks["tracks"].as_array().map(Vec::len), Some(1));

        let stats = stats_payload(
            &PlaybackStats {
                video_codec: "hevc".into(),
                width: 1920,
                height: 1080,
                fps: 23.976,
                hwdec: "vaapi".into(),
                dropped_frames: 2,
                audio_codec: "aac".into(),
                cache_bytes: 4096,
            },
            tag,
        );
        assert_eq!(stats["diagnosticId"], 19);
        assert_eq!(stats["loadGeneration"], 3);
        assert_eq!(stats["videoCodec"], "hevc");

        let error = error_payload("playbackInterrupted", "eof", tag);
        assert_eq!(error["diagnosticId"], 19);
        assert_eq!(error["loadGeneration"], 3);
        assert_eq!(error["code"], "playbackInterrupted");
        assert_eq!(error["detail"], "eof");
    }

    #[test]
    fn delayed_old_file_loaded_cannot_take_new_selection() {
        let old_tag = SessionTag {
            diagnostic_id: 1,
            load_generation: 1,
            ..SessionTag::default()
        };
        let new_tag = SessionTag {
            diagnostic_id: 2,
            load_generation: 2,
            ..SessionTag::default()
        };
        let old_selection = PostLoadSelection {
            audio_track: Some(1),
            subtitle_track: Some("old-sub".to_owned()),
            external_subtitles: Vec::new(),
        };
        let new_selection = PostLoadSelection {
            audio_track: Some(2),
            subtitle_track: Some("new-sub".to_owned()),
            external_subtitles: vec![ExternalSubtitle {
                url: "new.srt".to_owned(),
                title: Some("New".to_owned()),
                lang: Some("eng".to_owned()),
                select: true,
            }],
        };
        let mut pending = PendingAfterLoads::default();
        pending.stage(Some(101), old_tag, old_selection);
        pending.clear_for_new_load();
        pending.stage(Some(102), new_tag, new_selection.clone());

        // Delayed FILE_LOADED for the replaced entry has no selection and must
        // leave the new entry's choices untouched.
        assert!(pending.take(Some(101), old_tag).is_none());
        let applied = pending
            .take(Some(102), new_tag)
            .expect("new selection must remain");
        assert_eq!(applied.audio_track, Some(2));
        assert_eq!(applied.subtitle_track.as_deref(), Some("new-sub"));
        assert_eq!(applied.external_subtitles.len(), 1);
        assert_eq!(applied.external_subtitles[0].url, "new.srt");
        assert!(pending.take(Some(102), new_tag).is_none());

        // Same entry id with an older tag also cannot steal the new selection.
        let mut pending = PendingAfterLoads::default();
        pending.stage(Some(7), new_tag, new_selection);
        assert!(pending.take(Some(7), old_tag).is_none());
        assert!(pending.take(Some(7), new_tag).is_some());
    }

    #[test]
    fn pending_selection_is_cleared_on_replace_and_end_file() {
        let tag = SessionTag {
            diagnostic_id: 5,
            load_generation: 9,
            ..SessionTag::default()
        };
        let selection = PostLoadSelection {
            audio_track: Some(4),
            subtitle_track: None,
            external_subtitles: Vec::new(),
        };
        let mut pending = PendingAfterLoads::default();
        pending.stage(Some(11), tag, selection.clone());
        pending.clear_for_new_load();
        assert!(pending.take(Some(11), tag).is_none());

        pending.stage(Some(12), tag, selection.clone());
        pending.remove_entry(12, tag);
        assert!(pending.take(Some(12), tag).is_none());

        // Unbound fallback is also cleaned up by tag on END_FILE.
        pending.stage(None, tag, selection);
        pending.remove_entry(12, tag);
        assert!(pending.take(None, tag).is_none());
    }

    #[test]
    fn parses_fw_bytes_from_demuxer_cache_state_json() {
        let raw = r#"{"cache-end":2.967,"total-bytes":67408,"fw-bytes":37312,"idle":true}"#;
        assert_eq!(parse_demuxer_cache_fw_bytes(raw), Some(37312));

        let fallback = r#"{"total-bytes":123456}"#;
        assert_eq!(parse_demuxer_cache_fw_bytes(fallback), Some(123456));

        let negative = r#"{"fw-bytes":-5}"#;
        assert_eq!(parse_demuxer_cache_fw_bytes(negative), Some(0));

        assert_eq!(parse_demuxer_cache_fw_bytes("not json"), None);
        assert_eq!(parse_demuxer_cache_fw_bytes("{}"), None);
    }

    #[test]
    fn sanitizes_and_formats_demuxer_cache_limits() {
        assert_eq!(sanitize_cache_max_mb(None), DEFAULT_CACHE_MAX_MB);
        assert_eq!(sanitize_cache_max_mb(Some(&json!(0))), MIN_CACHE_MAX_MB);
        assert_eq!(sanitize_cache_max_mb(Some(&json!(16))), MIN_CACHE_MAX_MB);
        assert_eq!(sanitize_cache_max_mb(Some(&json!(512))), 512);
        assert_eq!(sanitize_cache_max_mb(Some(&json!(9999))), MAX_CACHE_MAX_MB);
        assert_eq!(
            sanitize_cache_max_mb(Some(&json!("bad"))),
            DEFAULT_CACHE_MAX_MB
        );

        assert_eq!(
            demuxer_cache_limits(150),
            ("150MiB".to_owned(), "50MiB".to_owned())
        );
        assert_eq!(
            demuxer_cache_limits(32),
            ("32MiB".to_owned(), "16MiB".to_owned())
        );
        assert_eq!(
            demuxer_cache_limits(2048),
            ("2048MiB".to_owned(), "512MiB".to_owned())
        );
    }
}
