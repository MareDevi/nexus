//! Linux GTK 4 `GtkGLArea` + `libmpv` Render API zero-copy video surface.

#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::HashMap;
use nexus_diagnostics::{record, Event};
use std::ffi::{CStr, CString, c_int, c_void};
use std::ptr;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use nsh_platform_linux::gtk4::{self as gtk, glib, prelude::*};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::{Value as JsonValue, json};

use crate::mpv_ffi::{
    self, GlProcResolver, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED, MPV_EVENT_LOG_MESSAGE,
    MPV_EVENT_NONE, MPV_EVENT_PROPERTY_CHANGE, MPV_EVENT_SHUTDOWN, MPV_FORMAT_DOUBLE,
    MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NONE, MPV_FORMAT_STRING,
    MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_PARAM_FLIP_Y, MPV_RENDER_PARAM_INVALID,
    MPV_RENDER_PARAM_OPENGL_FBO, MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, MPV_RENDER_UPDATE_FRAME,
    mpv_event_end_file, mpv_event_log_message, mpv_event_property, mpv_handle, mpv_opengl_fbo,
    mpv_opengl_init_params, mpv_render_context, mpv_render_param,
};

#[derive(Clone, Debug)]
pub(crate) struct LoadRequest {
    pub diagnostic_id: u32,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub start_seconds: Option<f64>,
    pub audio_track: Option<i64>,
    pub subtitle_track: Option<String>,
    pub external_subtitles: Vec<ExternalSubtitle>,
    pub paused: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct ExternalSubtitle {
    pub url: String,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub select: bool,
}

pub(crate) struct HandlePtr(pub *mut mpv_handle);
unsafe impl Send for HandlePtr {}
unsafe impl Sync for HandlePtr {}

struct RenderCtxPtr(*mut mpv_render_context);
unsafe impl Send for RenderCtxPtr {}

struct UpdateCallbackCtx {
    gl_area: glib::SendWeakRef<gtk::GLArea>,
    alive: Arc<AtomicBool>,
}

unsafe extern "C" fn on_mpv_render_update(cb_ctx: *mut c_void) {
    if cb_ctx.is_null() {
        return;
    }
    let ctx = unsafe { &*(cb_ctx as *const UpdateCallbackCtx) };
    if !ctx.alive.load(Ordering::Relaxed) {
        return;
    }
    let weak = ctx.gl_area.clone();
    let alive = Arc::clone(&ctx.alive);
    glib::idle_add_once(move || {
        if alive.load(Ordering::Relaxed)
            && let Some(area) = weak.upgrade()
        {
            area.queue_render();
        }
    });
}

struct MpvLiveState {
    handle: Arc<HandlePtr>,
    render_ctx: RenderCtxPtr,
    _resolver: Box<GlProcResolver>,
    update_cb_ctx: *mut UpdateCallbackCtx,
    alive: Arc<AtomicBool>,
    event_thread: Option<JoinHandle<()>>,
    pending_after_load: Arc<Mutex<Option<PostLoadSelection>>>,
    sessions: Arc<Mutex<HashMap<i64, u32>>>,
}

#[derive(Clone, Debug)]
pub(crate) struct PostLoadSelection {
    pub audio_track: Option<i64>,
    pub subtitle_track: Option<String>,
    pub external_subtitles: Vec<ExternalSubtitle>,
}

struct SurfaceInner {
    ctx: ComponentContext,
    live: Option<MpvLiveState>,
    pending_load: Option<LoadRequest>,
    hwdec: String,
    sub_fonts_dir: String,
    mpv_config_dir: String,
    initial_shaders: Vec<String>,
    external_config_active: bool,
}

pub struct MpvGlSurface {
    gl_area: gtk::GLArea,
    inner: Rc<RefCell<SurfaceInner>>,
}

impl MpvGlSurface {
    pub fn new(ctx: ComponentContext) -> Self {
        let gl_area = gtk::GLArea::new();
        gl_area.set_hexpand(true);
        gl_area.set_vexpand(true);
        gl_area.set_auto_render(false);
        gl_area.set_has_depth_buffer(false);
        gl_area.set_has_stencil_buffer(false);

        let inner = Rc::new(RefCell::new(SurfaceInner {
            ctx,
            live: None,
            pending_load: None,
            hwdec: "auto-safe".to_owned(),
            sub_fonts_dir: String::new(),
            mpv_config_dir: String::new(),
            initial_shaders: Vec::new(),
            external_config_active: false,
        }));

        {
            let inner_ref = Rc::clone(&inner);
            gl_area.connect_realize(move |area| {
                init_mpv_on_realize(area, &inner_ref);
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            gl_area.connect_render(move |area, _gl_ctx| {
                render_mpv_frame(area, &inner_ref);
                glib::Propagation::Stop
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            gl_area.connect_unrealize(move |area| {
                teardown_mpv_on_unrealize(area, &inner_ref);
            });
        }

        Self { gl_area, inner }
    }

    fn execute_load(&self, req: LoadRequest) {
        let mut guard = self.inner.borrow_mut();
        if let Some(live) = guard.live.as_ref() {
            apply_load_request(live, &req, &guard.ctx);
        } else {
            guard.pending_load = Some(req);
        }
    }
}

impl Drop for MpvGlSurface {
    fn drop(&mut self) {
        teardown_mpv_on_unrealize(&self.gl_area, &self.inner);
    }
}

impl NativeComponent for MpvGlSurface {
    fn widget(&self) -> gtk::Widget {
        self.gl_area.clone().upcast()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        match name {
            "hwdec" => {
                if let Some(hwdec) = value.and_then(|v| v.as_str()) {
                    let mut guard = self.inner.borrow_mut();
                    guard.hwdec = hwdec.to_owned();
                    if let Some(live) = guard.live.as_ref() {
                        let _ = unsafe { mpv_ffi::set_property_str(live.handle.0, "hwdec", hwdec) };
                    }
                }
            }
            "subFontsDir" => {
                let dir = value.and_then(|v| v.as_str()).unwrap_or("").trim().to_owned();
                let mut guard = self.inner.borrow_mut();
                guard.sub_fonts_dir = dir.clone();
                if let Some(live) = guard.live.as_ref() {
                    let _ = unsafe {
                        mpv_ffi::set_property_str(live.handle.0, "sub-fonts-dir", &dir)
                    };
                }
            }
            "mpvConfigDir" => {
                let dir = value.and_then(|v| v.as_str()).unwrap_or("").trim().to_owned();
                self.inner.borrow_mut().mpv_config_dir = dir;
            }
            "initialShaders" => {
                let shaders = parse_shader_list(value);
                self.inner.borrow_mut().initial_shaders = shaders;
            }
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        match name {
            "load" => {
                if let Some(req) = parse_load_request(args) {
                    self.execute_load(req);
                }
            }
            "setPaused" => {
                let paused = args.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
                with_live_handle(&self.inner, |h| {
                    let _ = unsafe {
                        mpv_ffi::set_property_str(h, "pause", if paused { "yes" } else { "no" })
                    };
                });
            }
            "togglePause" => {
                with_live_handle(&self.inner, |h| {
                    let _ = unsafe { mpv_ffi::run_command(h, &["no-osd", "cycle", "pause"]) };
                });
            }
            "seek" => {
                if let Some(sec) = args.get("seconds").and_then(|v| v.as_f64()) {
                    let s = format!("{:.3}", sec.max(0.0));
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe {
                            mpv_ffi::run_command(h, &["no-osd", "seek", &s, "absolute"])
                        };
                    });
                }
            }
            "seekRelative" => {
                if let Some(delta) = args.get("seconds").and_then(|v| v.as_f64()) {
                    let s = format!("{:.3}", delta);
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe {
                            mpv_ffi::run_command(h, &["no-osd", "seek", &s, "relative"])
                        };
                    });
                }
            }
            "setVolume" => {
                if let Some(vol) = args.get("volume").and_then(|v| v.as_f64()) {
                    let clamped = vol.clamp(0.0, 150.0);
                    let s = format!("{:.1}", clamped);
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe { mpv_ffi::set_property_str(h, "volume", &s) };
                    });
                }
            }
            "setMute" => {
                let muted = args.get("muted").and_then(|v| v.as_bool()).unwrap_or(false);
                with_live_handle(&self.inner, |h| {
                    let _ = unsafe {
                        mpv_ffi::set_property_str(h, "mute", if muted { "yes" } else { "no" })
                    };
                });
            }
            "setSpeed" => {
                if let Some(speed) = args.get("speed").and_then(|v| v.as_f64()) {
                    let clamped = speed.clamp(0.25, 4.0);
                    let s = format!("{:.2}", clamped);
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe { mpv_ffi::set_property_str(h, "speed", &s) };
                    });
                }
            }
            "setAudioTrack" => {
                if let Some(id) = args.get("id").and_then(|v| v.as_i64()) {
                    let s = id.to_string();
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe { mpv_ffi::set_property_str(h, "aid", &s) };
                    });
                }
            }
            "setSubtitleTrack" => {
                let val = match args.get("id") {
                    Some(JsonValue::String(s)) => s.clone(),
                    Some(JsonValue::Number(n)) => n.to_string(),
                    _ => "no".to_owned(),
                };
                with_live_handle(&self.inner, |h| {
                    let _ = unsafe { mpv_ffi::set_property_str(h, "sid", &val) };
                });
            }
            "addSubtitle" => {
                if let Some(url) = args.get("url").and_then(|v| v.as_str()) {
                    let title = args.get("title").and_then(|v| v.as_str()).unwrap_or("");
                    let lang = args.get("lang").and_then(|v| v.as_str()).unwrap_or("");
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe {
                            mpv_ffi::run_command(
                                h,
                                &["no-osd", "sub-add", url, "select", title, lang],
                            )
                        };
                    });
                }
            }
            "keypress" => {
                if let Some(key) = args.get("key").and_then(|v| v.as_str())
                    && !key.trim().is_empty()
                {
                    with_live_handle(&self.inner, |h| {
                        let _ = unsafe { mpv_ffi::run_command(h, &["keypress", key.trim()]) };
                    });
                }
            }
            "setShaders" => {
                let shaders = parse_shader_list(args.get("shaders"));
                let mut guard = self.inner.borrow_mut();
                if guard.external_config_active {
                    return;
                }
                if let Some(live) = guard.live.as_ref() {
                    match mpv_ffi::resolve_builtin_shaders_dir() {
                        Some(dir) => {
                            let res = unsafe {
                                mpv_ffi::apply_builtin_shaders(live.handle.0, &dir, &shaders)
                            };
                            match res {
                                Ok(glsl) => {
                                    guard.initial_shaders = shaders;
                                    guard.ctx.emit(
                                        "debug",
                                        json!({ "kind": "setShaders", "ok": true, "glslShaders": glsl }),
                                    );
                                }
                                Err(err) => {
                                    guard.ctx.emit(
                                        "debug",
                                        json!({ "kind": "setShaders", "ok": false, "error": err }),
                                    );
                                }
                            }
                        }
                        None => {
                            guard.ctx.emit(
                                "debug",
                                json!({ "kind": "setShaders", "ok": false, "error": "builtin shaders directory unavailable" }),
                            );
                        }
                    }
                } else {
                    guard.initial_shaders = shaders;
                }
            }
            "stop" => {
                with_live_handle(&self.inner, |h| {
                    let _ = unsafe { mpv_ffi::run_command(h, &["stop"]) };
                });
            }
            _ => {}
        }
    }
}

fn with_live_handle<F: FnOnce(*mut mpv_handle)>(inner: &Rc<RefCell<SurfaceInner>>, f: F) {
    let guard = inner.borrow();
    if let Some(live) = guard.live.as_ref() {
        f(live.handle.0);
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
    let paused = args.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
    let external_subtitles = args
        .get("externalSubtitles")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let sub_url = item.get("url")?.as_str()?.to_owned();
                    Some(ExternalSubtitle {
                        url: sub_url,
                        title: item.get("title").and_then(|v| v.as_str()).map(str::to_owned),
                        lang: item.get("lang").and_then(|v| v.as_str()).map(str::to_owned),
                        select: item.get("select").and_then(|v| v.as_bool()).unwrap_or(false),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    Some(LoadRequest {
        diagnostic_id: args.get("diagnosticId").and_then(JsonValue::as_u64).and_then(|n| u32::try_from(n).ok()).unwrap_or_default(),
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
        assert!(parse_shader_list(Some(&json!("CfL_Prediction.glsl:SSimDownscaler.glsl"))).is_empty());
        assert!(parse_shader_list(None).is_empty());
    }
}

fn init_mpv_on_realize(area: &gtk::GLArea, inner: &Rc<RefCell<SurfaceInner>>) {
    area.make_current();
    if let Some(err) = area.error() {
        let sid = inner.borrow().pending_load.as_ref().map_or(0, |req| req.diagnostic_id);
        record(Event::new("mpv.error", sid));
        inner.borrow().ctx.emit(
            "error",
            json!({ "code": "glContextFailed", "detail": format!("{err}") }),
        );
        return;
    }

    let (hwdec, sub_fonts_dir, mpv_config_dir, initial_shaders, ctx, pending_load) = {
        let mut guard = inner.borrow_mut();
        if guard.live.is_some() {
            return;
        }
        (
            guard.hwdec.clone(),
            guard.sub_fonts_dir.clone(),
            guard.mpv_config_dir.clone(),
            guard.initial_shaders.clone(),
            guard.ctx.clone(),
            guard.pending_load.take(),
        )
    };

    mpv_ffi::ensure_c_numeric_locale();
    // SAFETY: Creating and initializing libmpv handle on the GTK main thread.
    let handle = unsafe { mpv_ffi::mpv_create() };
    if handle.is_null() {
        record(Event::new("mpv.error", pending_load.as_ref().map_or(0, |req| req.diagnostic_id)));
        ctx.emit("error", json!({ "code": "createPlayerFailed" }));
        return;
    }

    let custom_conf = mpv_ffi::resolve_mpv_conf_in_dir(&mpv_config_dir);
    let custom_conf = custom_conf.filter(|paths| paths.dir.is_dir());
    let is_external = custom_conf.is_some();
    inner.borrow_mut().external_config_active = is_external;
    let mut has_input_conf = false;

    unsafe {
        let _ = mpv_ffi::set_option_str(handle, "hwdec", &hwdec);
        let _ = mpv_ffi::set_option_str(handle, "sub-ass", "yes");
        let _ = mpv_ffi::set_option_str(handle, "embeddedfonts", "yes");
        if !sub_fonts_dir.trim().is_empty() {
            let _ = mpv_ffi::set_option_str(handle, "sub-fonts-dir", sub_fonts_dir.trim());
        }
        let _ = mpv_ffi::set_option_str(handle, "keep-open", "yes");
        let _ = mpv_ffi::set_option_str(handle, "audio-client-name", "Nexus");
        let _ = mpv_ffi::set_option_str(handle, "demuxer-max-bytes", "150MiB");
        let _ = mpv_ffi::set_option_str(handle, "demuxer-max-back-bytes", "50MiB");

        // When user selected a custom MPV config directory (e.g. ~/.config/mpv),
        // enable `config=yes` and set `config-dir` so libmpv loads `mpv.conf`,
        // `input.conf`, `script-opts/`, and resolves `~~/` shader/font paths there.
        if let Some(paths) = &custom_conf {
            let dir_str = paths.dir.to_string_lossy();
            let _ = mpv_ffi::set_option_str(handle, "config", "yes");
            let _ = mpv_ffi::set_option_str(handle, "config-dir", &dir_str);
            if paths.input_conf.is_file() {
                let input_str = paths.input_conf.to_string_lossy();
                let _ = mpv_ffi::set_option_str(handle, "input-conf", &input_str);
                has_input_conf = true;
            }
        } else {
            mpv_ffi::apply_builtin_quality_baseline(handle);
        }
        let _ = mpv_ffi::set_option_str(handle, "vo", "libmpv");
        let _ = mpv_ffi::set_option_str(handle, "osc", "no");
        // Allow `show-text` feedback from user's input.conf (e.g. shader switching),
        // while keeping Nexus's own transport commands silent via `no-osd`.
        let _ = mpv_ffi::set_option_str(handle, "osd-level", if has_input_conf { "1" } else { "0" });
        mpv_ffi::configure_keyboard(handle, custom_conf.is_some());
    }

    let init_rc = unsafe { mpv_ffi::mpv_initialize(handle) };
    if init_rc < 0 {
        let msg = mpv_ffi::error_message(init_rc);
        unsafe { mpv_ffi::mpv_terminate_destroy(handle) };
        record(Event::new("mpv.error", pending_load.as_ref().map_or(0, |req| req.diagnostic_id)));
        ctx.emit("error", json!({ "code": "initFailed", "detail": msg }));
        return;
    }

    // Re-enforce embedded GtkGLArea invariants after `mpv_initialize()` in case
    // `config=yes` loaded a user `mpv.conf` containing `vo=gpu-next` or `osc=yes`.
    unsafe {
        let _ = mpv_ffi::set_property_str(handle, "vo", "libmpv");
        let _ = mpv_ffi::set_property_str(handle, "osc", "no");
        let _ = mpv_ffi::set_property_str(
            handle,
            "osd-level",
            if has_input_conf { "1" } else { "0" },
        );
        if !is_external && !initial_shaders.is_empty() {
            match mpv_ffi::resolve_builtin_shaders_dir() {
                Some(dir) => {
                    if let Err(err) = mpv_ffi::apply_builtin_shaders(handle, &dir, &initial_shaders) {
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

    let resolver = Box::new(GlProcResolver::new());
    let mut gl_init = mpv_opengl_init_params {
        get_proc_address: Some(mpv_ffi::mpv_gl_get_proc_address),
        get_proc_address_ctx: (&*resolver as *const GlProcResolver) as *mut c_void,
    };
    let api_type = CString::new("opengl").unwrap();
    let mut render_params = [
        mpv_render_param {
            type_: MPV_RENDER_PARAM_API_TYPE,
            data: api_type.as_ptr() as *mut c_void,
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
            data: (&mut gl_init as *mut mpv_opengl_init_params).cast(),
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_INVALID,
            data: ptr::null_mut(),
        },
    ];

    let mut render_ctx: *mut mpv_render_context = ptr::null_mut();
    let rc = unsafe {
        mpv_ffi::mpv_render_context_create(&mut render_ctx, handle, render_params.as_mut_ptr())
    };
    if rc < 0 || render_ctx.is_null() {
        let msg = mpv_ffi::error_message(rc);
        unsafe { mpv_ffi::mpv_terminate_destroy(handle) };
        record(Event::new("mpv.error", pending_load.as_ref().map_or(0, |req| req.diagnostic_id)));
        ctx.emit(
            "error",
            json!({ "code": "renderContextFailed", "detail": msg }),
        );
        return;
    }

    let alive = Arc::new(AtomicBool::new(true));
    let update_cb_ctx = Box::into_raw(Box::new(UpdateCallbackCtx {
        gl_area: area.downgrade().into(),
        alive: Arc::clone(&alive),
    }));
    unsafe {
        mpv_ffi::mpv_render_context_set_update_callback(
            render_ctx,
            Some(on_mpv_render_update),
            update_cb_ctx.cast(),
        );
    }

    // Observe core playback and diagnostic properties
    unsafe {
        mpv_ffi::request_log_messages(handle, "warn");
        mpv_ffi::observe_property(handle, 1, "time-pos", MPV_FORMAT_DOUBLE);
        mpv_ffi::observe_property(handle, 2, "duration", MPV_FORMAT_DOUBLE);
        mpv_ffi::observe_property(handle, 3, "pause", MPV_FORMAT_FLAG);
        mpv_ffi::observe_property(handle, 4, "eof-reached", MPV_FORMAT_FLAG);
        mpv_ffi::observe_property(handle, 5, "paused-for-cache", MPV_FORMAT_FLAG);
        mpv_ffi::observe_property(handle, 6, "cache-buffering-state", MPV_FORMAT_INT64);
        mpv_ffi::observe_property(handle, 7, "volume", MPV_FORMAT_DOUBLE);
        mpv_ffi::observe_property(handle, 8, "mute", MPV_FORMAT_FLAG);
        mpv_ffi::observe_property(handle, 9, "speed", MPV_FORMAT_DOUBLE);
        mpv_ffi::observe_property(handle, 10, "demuxer-cache-duration", MPV_FORMAT_DOUBLE);
        mpv_ffi::observe_property(handle, 11, "track-list", MPV_FORMAT_NONE);
        mpv_ffi::observe_property(handle, 12, "hwdec-current", MPV_FORMAT_STRING);
        mpv_ffi::observe_property(handle, 13, "frame-drop-count", MPV_FORMAT_INT64);
    }

    let handle_arc = Arc::new(HandlePtr(handle));
    let pending_after_load = Arc::new(Mutex::new(None));

    let event_handle = Arc::clone(&handle_arc);
    let event_alive = Arc::clone(&alive);
    let event_ctx = ctx.clone();
    let event_post_load = Arc::clone(&pending_after_load);

    let sessions = Arc::new(Mutex::new(HashMap::new()));
    let event_sessions = Arc::clone(&sessions);
    let event_thread = thread::Builder::new()
        .name("nexus-mpv-events".to_owned())
        .spawn(move || {
            run_mpv_event_loop(event_handle, event_alive, event_ctx, event_post_load, event_sessions);
        })
        .ok();

    let live = MpvLiveState {
        handle: handle_arc,
        render_ctx: RenderCtxPtr(render_ctx),
        _resolver: resolver,
        update_cb_ctx,
        alive,
        event_thread,
        pending_after_load,
        sessions,
    };

    if let Some(req) = pending_load {
        apply_load_request(&live, &req, &ctx);
    }

    inner.borrow_mut().live = Some(live);
    ctx.emit(
        "ready",
        json!({
            "apiVersion": mpv_ffi::client_api_version_string(),
            "backend": "opengl",
        }),
    );
}

pub(crate) fn apply_load_request_raw(
    handle: *mut mpv_handle,
    pending_after_load: &Arc<Mutex<Option<PostLoadSelection>>>,
    sessions: &Arc<Mutex<HashMap<i64, u32>>>,
    req: &LoadRequest,
    ctx: &ComponentContext,
) {
    let header_str = mpv_ffi::format_mpv_http_headers(&req.headers);
    if !header_str.is_empty() {
        let _ = unsafe { mpv_ffi::set_property_str(handle, "http-header-fields", &header_str) };
    }

    if let Some(start) = req.start_seconds
        && start > 0.5
    {
        let start_str = format!("{start:.3}");
        let _ = unsafe { mpv_ffi::set_property_str(handle, "start", &start_str) };
    } else {
        let _ = unsafe { mpv_ffi::set_property_str(handle, "start", "none") };
    }

    let _ = unsafe {
        mpv_ffi::set_property_str(handle, "pause", if req.paused { "yes" } else { "no" })
    };

    if let Ok(mut slot) = pending_after_load.lock() {
        *slot = Some(PostLoadSelection {
            audio_track: req.audio_track,
            subtitle_track: req.subtitle_track.clone(),
            external_subtitles: req.external_subtitles.clone(),
        });
    }

    // START_FILE can arrive before the command returns. Associate the playlist
    // entry while the consumer waits, so a late END_FILE keeps the old id.
    let mut sessions_guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
    record(Event::new("mpv.load", req.diagnostic_id));
    if let Err(err) = unsafe { mpv_ffi::run_command(handle, &["loadfile", &req.url, "replace"]) } {
        record(Event::new("mpv.error", req.diagnostic_id));
        drop(sessions_guard);
        ctx.emit("error", json!({ "code": "loadFailed", "detail": err }));
    } else if let Some(id) = unsafe { mpv_ffi::get_property_str(handle, "playlist/0/id") }
        .and_then(|id| id.parse::<i64>().ok())
    {
        sessions_guard.insert(id, req.diagnostic_id);
    }
}

fn apply_load_request(live: &MpvLiveState, req: &LoadRequest, ctx: &ComponentContext) {
    apply_load_request_raw(
        live.handle.0,
        &live.pending_after_load,
        &live.sessions,
        req,
        ctx,
    );
}

fn render_mpv_frame(area: &gtk::GLArea, inner: &Rc<RefCell<SurfaceInner>>) {
    let guard = inner.borrow();
    let Some(live) = guard.live.as_ref() else {
        return;
    };

    let scale = area.scale_factor().max(1);
    let width = (area.width() * scale).max(1);
    let height = (area.height() * scale).max(1);
    let fbo_id = live._resolver.current_fbo();

    let mut fbo = mpv_opengl_fbo {
        fbo: fbo_id,
        w: width,
        h: height,
        internal_format: 0,
    };
    let mut flip_y: c_int = 1;
    let mut params = [
        mpv_render_param {
            type_: MPV_RENDER_PARAM_OPENGL_FBO,
            data: (&mut fbo as *mut mpv_opengl_fbo).cast(),
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_FLIP_Y,
            data: (&mut flip_y as *mut c_int).cast(),
        },
        mpv_render_param {
            type_: MPV_RENDER_PARAM_INVALID,
            data: ptr::null_mut(),
        },
    ];

    unsafe {
        let flags = mpv_ffi::mpv_render_context_update(live.render_ctx.0);
        if (flags & MPV_RENDER_UPDATE_FRAME) != 0 || width > 0 {
            let _ = mpv_ffi::mpv_render_context_render(live.render_ctx.0, params.as_mut_ptr());
        }
    }
}

fn teardown_mpv_on_unrealize(area: &gtk::GLArea, inner: &Rc<RefCell<SurfaceInner>>) {
    let live = inner.borrow_mut().live.take();
    let Some(mut live) = live else {
        return;
    };

    live.alive.store(false, Ordering::SeqCst);

    if area.is_realized() {
        area.make_current();
    }

    unsafe {
        mpv_ffi::mpv_render_context_set_update_callback(live.render_ctx.0, None, ptr::null_mut());
        mpv_ffi::mpv_render_context_free(live.render_ctx.0);
        mpv_ffi::mpv_wakeup(live.handle.0);
    }

    if let Some(join) = live.event_thread.take() {
        let _ = join.join();
    }

    unsafe {
        mpv_ffi::mpv_terminate_destroy(live.handle.0);
        if !live.update_cb_ctx.is_null() {
            drop(Box::from_raw(live.update_cb_ctx));
        }
    }
}

#[derive(Default)]
struct PlaybackSnapshot {
    position: f64,
    duration: f64,
    paused: bool,
    eof: bool,
    buffering: bool,
    buffer_percent: i64,
    cache_duration: f64,
    volume: f64,
    muted: bool,
    speed: f64,
}

pub(crate) fn run_mpv_event_loop(
    handle: Arc<HandlePtr>,
    alive: Arc<AtomicBool>,
    ctx: ComponentContext,
    pending_after_load: Arc<Mutex<Option<PostLoadSelection>>>,
    sessions: Arc<Mutex<HashMap<i64, u32>>>,
) {
    let mut state = PlaybackSnapshot {
        volume: 100.0,
        speed: 1.0,
        ..PlaybackSnapshot::default()
    };
    let mut last_state_emit = Instant::now() - Duration::from_secs(1);
    let mut last_stats_emit = Instant::now() - Duration::from_secs(2);
    let mut state_dirty = false;

    let mut current = None;
    let mut diagnostic_id = 0;
    let mut loaded = false;
    let mut initial_position = None;
    let mut playing = false;
    let mut buffering_since = None;
    while alive.load(Ordering::Relaxed) {
        let ev_ptr = unsafe { mpv_ffi::mpv_wait_event(handle.0, 0.2) };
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
                    let level = unsafe { CStr::from_ptr(msg.level) }.to_bytes();
                    if matches!(level, b"error" | b"fatal") {
                        record(Event::new("mpv.backend_error", diagnostic_id));
                    }
                }
            }
            mpv_ffi::MPV_EVENT_START_FILE if !ev.data.is_null() => {
                // mpv_event_start_file contains a single int64 playlist_entry_id.
                let id = unsafe { *ev.data.cast::<i64>() };
                current = Some(id);
                state.position = 0.0;
                state.duration = 0.0;
                state.eof = false;
                state.cache_duration = 0.0;
                state.buffer_percent = 0;
                state_dirty = false;
                diagnostic_id = sessions.lock().ok().and_then(|map| map.get(&id).copied()).unwrap_or(0);
                loaded = false;
                initial_position = None;
                playing = false;
                buffering_since = None;
            }
            MPV_EVENT_FILE_LOADED => {
                loaded = true;
                record(Event::new("mpv.loaded",diagnostic_id));
                if let Ok(mut slot) = pending_after_load.lock()
                    && let Some(sel) = slot.take()
                {
                    if let Some(aid) = sel.audio_track {
                        let s = aid.to_string();
                        let _ = unsafe { mpv_ffi::set_property_str(handle.0, "aid", &s) };
                    }
                    if let Some(sid) = sel.subtitle_track {
                        let _ = unsafe { mpv_ffi::set_property_str(handle.0, "sid", &sid) };
                    }
                    for sub in sel.external_subtitles {
                        let flag = if sub.select { "select" } else { "auto" };
                        let title = sub.title.as_deref().unwrap_or("");
                        let lang = sub.lang.as_deref().unwrap_or("");
                        let _ = unsafe {
                            mpv_ffi::run_command(handle.0, &["sub-add", &sub.url, flag, title, lang])
                        };
                    }
                }
                emit_tracks(handle.0, &ctx);
                emit_stats(handle.0, &ctx);
                state_dirty = true;
            }
            MPV_EVENT_END_FILE => {
                if !ev.data.is_null() {
                    let end = unsafe { &*(ev.data as *const mpv_event_end_file) };
                    let ended = sessions.lock().ok().and_then(|mut map| map.remove(&end.playlist_entry_id)).unwrap_or(0);
                    record(Event::new(if end.error < 0 { "mpv.error" } else { "mpv.end" },ended));
                    if current == Some(end.playlist_entry_id) {
                        loaded = false;
                        diagnostic_id = 0;
                    }
                    if end.error < 0 {
                        ctx.emit(
                            "error",
                            json!({ "code": "playbackInterrupted", "detail": mpv_ffi::error_message(end.error) }),
                        );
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
                        if loaded && !playing && !state.paused && !state.buffering {
                            let first = initial_position.get_or_insert(state.position);
                            if state.position > *first {
                                playing = true;
                                record(Event::new("mpv.started",diagnostic_id));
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
                        state.paused = unsafe { *(prop.data as *const c_int) } != 0;
                        state_dirty = true;
                        immediate = true;
                    }
                    "eof-reached" if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
                        state.eof = unsafe { *(prop.data as *const c_int) } != 0;
                        state_dirty = true;
                        immediate = true;
                    }
                    "paused-for-cache" if prop.format == MPV_FORMAT_FLAG && !prop.data.is_null() => {
                        state.buffering = unsafe { *(prop.data as *const c_int) } != 0;
                        if loaded && state.buffering && buffering_since.is_none() {
                            buffering_since = Some(Instant::now());
                            record(Event::new("mpv.buffer",diagnostic_id));
                        } else if !state.buffering && let Some(start) = buffering_since.take() {
                            let mut event = Event::new("mpv.resume",diagnostic_id);
                            event.ms = Some(start.elapsed().as_millis() as u32);
                            record(event);
                        }
                        state_dirty = true;
                        immediate = true;
                    }
                    "cache-buffering-state" if prop.format == MPV_FORMAT_INT64 && !prop.data.is_null() => {
                        state.buffer_percent = unsafe { *(prop.data as *const i64) }.clamp(0, 100);
                        state_dirty = true;
                    }
                    "demuxer-cache-duration" if prop.format == MPV_FORMAT_DOUBLE && !prop.data.is_null() => {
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
                        emit_tracks(handle.0, &ctx);
                    }
                    "hwdec-current" | "frame-drop-count" => {
                        if last_stats_emit.elapsed() >= Duration::from_millis(800) {
                            emit_stats(handle.0, &ctx);
                            last_stats_emit = Instant::now();
                        }
                    }
                    _ => {}
                }

                if state_dirty
                    && (immediate || last_state_emit.elapsed() >= Duration::from_millis(200))
                {
                    emit_state(&state, diagnostic_id, &ctx);
                    last_state_emit = Instant::now();
                    state_dirty = false;
                }
            }
            _ => {}
        }

        if state_dirty && last_state_emit.elapsed() >= Duration::from_millis(250) {
            emit_state(&state, diagnostic_id, &ctx);
            last_state_emit = Instant::now();
            state_dirty = false;
        }
        if last_stats_emit.elapsed() >= Duration::from_secs(1) && state.duration > 0.0 {
            emit_stats(handle.0, &ctx);
            last_stats_emit = Instant::now();
        }
    }
}

fn emit_state(state: &PlaybackSnapshot, diagnostic_id: u32, ctx: &ComponentContext) {
    ctx.emit(
        "state",
        json!({
            "diagnosticId": diagnostic_id,
            "position": state.position,
            "duration": state.duration,
            "paused": state.paused,
            "eof": state.eof,
            "buffering": state.buffering,
            "bufferPercent": state.buffer_percent,
            "cacheDuration": state.cache_duration,
            "volume": state.volume,
            "muted": state.muted,
            "speed": state.speed,
        }),
    );
}

fn emit_tracks(handle: *mut mpv_handle, ctx: &ComponentContext) {
    let count: usize = unsafe { mpv_ffi::get_property_str(handle, "track-list/count") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let mut tracks = Vec::with_capacity(count);
    for i in 0..count {
        let kind = unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/type")) }
            .unwrap_or_default();
        if kind != "audio" && kind != "sub" {
            continue;
        }
        let id: i64 = unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/id")) }
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        let title = unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/title")) };
        let lang = unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/lang")) };
        let codec = unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/codec")) };
        let selected =
            unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/selected")) }
                .as_deref()
                == Some("yes");
        let external =
            unsafe { mpv_ffi::get_property_str(handle, &format!("track-list/{i}/external")) }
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

    ctx.emit("tracks", json!({ "tracks": tracks }));
}

fn emit_stats(handle: *mut mpv_handle, ctx: &ComponentContext) {
    let video_codec = unsafe { mpv_ffi::get_property_str(handle, "video-format") }
        .or_else(|| unsafe { mpv_ffi::get_property_str(handle, "video-codec") })
        .unwrap_or_default();
    let width: i64 = unsafe { mpv_ffi::get_property_str(handle, "video-params/w") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let height: i64 = unsafe { mpv_ffi::get_property_str(handle, "video-params/h") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let fps: f64 = unsafe { mpv_ffi::get_property_str(handle, "estimated-vf-fps") }
        .or_else(|| unsafe { mpv_ffi::get_property_str(handle, "container-fps") })
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);
    let hwdec = unsafe { mpv_ffi::get_property_str(handle, "hwdec-current") }
        .filter(|s| !s.is_empty() && s != "no")
        .unwrap_or_else(|| "software".to_owned());
    let dropped_frames: i64 = unsafe { mpv_ffi::get_property_str(handle, "frame-drop-count") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let audio_codec = unsafe { mpv_ffi::get_property_str(handle, "audio-codec-name") }
        .unwrap_or_default();
    let cache_bytes: i64 = unsafe { mpv_ffi::get_property_str(handle, "demuxer-cache-state/fw-bytes") }
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    ctx.emit(
        "stats",
        json!({
            "videoCodec": video_codec,
            "width": width,
            "height": height,
            "fps": fps,
            "hwdec": hwdec,
            "droppedFrames": dropped_frames,
            "audioCodec": audio_codec,
            "cacheBytes": cache_bytes,
        }),
    );
}
