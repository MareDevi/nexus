//! Linux GTK 4 `GtkGLArea` + `libmpv` Render API zero-copy video surface.

#![cfg(target_os = "linux")]

use crate::playback::{
    DEFAULT_CACHE_MAX_MB, HandlePtr, LoadRequest, PendingAfterLoads, SessionTag,
    apply_load_request_raw, demuxer_cache_limits, parse_load_request, parse_shader_list,
    run_mpv_event_loop, sanitize_cache_max_mb,
};
use nexus_diagnostics::{Event, record};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{CString, c_int, c_void};
use std::ptr;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use nsh_platform_linux::gtk4::{self as gtk, glib, prelude::*};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::{Value as JsonValue, json};

use super::output::OutputTracker;
use crate::mpv::{
    self, GlProcResolver, MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_PARAM_FLIP_Y,
    MPV_RENDER_PARAM_INVALID, MPV_RENDER_PARAM_OPENGL_FBO, MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
    MPV_RENDER_UPDATE_FRAME, mpv_opengl_fbo, mpv_opengl_init_params, mpv_render_context,
    mpv_render_param,
};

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
    pending_after_load: Arc<Mutex<PendingAfterLoads>>,
    sessions: Arc<Mutex<HashMap<i64, SessionTag>>>,
}

struct SurfaceInner {
    ctx: ComponentContext,
    live: Option<MpvLiveState>,
    pending_load: Option<LoadRequest>,
    hwdec: String,
    cache_max_mb: u64,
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
            cache_max_mb: DEFAULT_CACHE_MAX_MB,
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
                        let _ = unsafe { mpv::set_property_str(live.handle.raw, "hwdec", hwdec) };
                    }
                }
            }
            "cacheMaxMb" => {
                let max_mb = sanitize_cache_max_mb(value);
                let mut guard = self.inner.borrow_mut();
                guard.cache_max_mb = max_mb;
                if let Some(live) = guard.live.as_ref() {
                    let (max_bytes, max_back_bytes) = demuxer_cache_limits(max_mb);
                    let _ = unsafe {
                        mpv::set_property_str(live.handle.raw, "demuxer-max-bytes", &max_bytes)
                    };
                    let _ = unsafe {
                        mpv::set_property_str(
                            live.handle.raw,
                            "demuxer-max-back-bytes",
                            &max_back_bytes,
                        )
                    };
                }
            }
            "subFontsDir" => {
                let dir = value
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let mut guard = self.inner.borrow_mut();
                guard.sub_fonts_dir = dir.clone();
                if let Some(live) = guard.live.as_ref() {
                    let _ =
                        unsafe { mpv::set_property_str(live.handle.raw, "sub-fonts-dir", &dir) };
                }
            }
            "mpvConfigDir" => {
                let dir = value
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_owned();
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
            "setShaders" => {
                let shaders = parse_shader_list(args.get("shaders"));
                let mut guard = self.inner.borrow_mut();
                if guard.external_config_active {
                    return;
                }
                if let Some(live) = guard.live.as_ref() {
                    live.handle.queue_shaders(shaders.clone());
                }
                guard.initial_shaders = shaders;
            }
            _ => with_live_handle(&self.inner, |h| {
                crate::playback::playback_command(h, name, args)
            }),
        }
    }
}

fn with_live_handle<F: FnOnce(&HandlePtr)>(inner: &Rc<RefCell<SurfaceInner>>, f: F) {
    let guard = inner.borrow();
    if let Some(live) = guard.live.as_ref() {
        f(&live.handle);
    }
}

fn init_mpv_on_realize(area: &gtk::GLArea, inner: &Rc<RefCell<SurfaceInner>>) {
    area.make_current();
    if let Some(err) = area.error() {
        let sid = inner
            .borrow()
            .pending_load
            .as_ref()
            .map_or(0, |req| req.diagnostic_id);
        let detail = format!("{err}");
        record(
            Event::new("mpv.error", sid)
                .with_message("GTK GLArea 上下文创建失败")
                .with_error(&detail)
                .with_location(concat!(file!(), ":", line!())),
        );
        inner.borrow().ctx.emit(
            "error",
            json!({ "code": "glContextFailed", "detail": detail }),
        );
        return;
    }

    let (hwdec, cache_max_mb, sub_fonts_dir, mpv_config_dir, initial_shaders, ctx, pending_load) = {
        let mut guard = inner.borrow_mut();
        if guard.live.is_some() {
            return;
        }
        (
            guard.hwdec.clone(),
            guard.cache_max_mb,
            guard.sub_fonts_dir.clone(),
            guard.mpv_config_dir.clone(),
            guard.initial_shaders.clone(),
            guard.ctx.clone(),
            guard.pending_load.take(),
        )
    };

    mpv::ensure_c_numeric_locale();
    // SAFETY: Creating and initializing libmpv handle on the GTK main thread.
    let handle = unsafe { mpv::mpv_create() };
    if handle.is_null() {
        record(
            Event::new(
                "mpv.error",
                pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
            )
            .with_message("mpv_create() 返回空指针")
            .with_location(concat!(file!(), ":", line!())),
        );
        ctx.emit("error", json!({ "code": "createPlayerFailed" }));
        return;
    }

    match crate::playback::initialize_player(
        handle,
        &hwdec,
        cache_max_mb,
        &sub_fonts_dir,
        &mpv_config_dir,
        &initial_shaders,
        &ctx,
    ) {
        Ok(external) => inner.borrow_mut().external_config_active = external,
        Err(msg) => {
            unsafe { mpv::mpv_terminate_destroy(handle) };
            record(
                Event::new(
                    "mpv.error",
                    pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
                )
                .with_message("libmpv 初始化失败")
                .with_error(&msg)
                .with_location(concat!(file!(), ":", line!())),
            );
            ctx.emit("error", json!({ "code": "initFailed", "detail": msg }));
            return;
        }
    }

    let resolver = Box::new(GlProcResolver::new());
    let mut gl_init = mpv_opengl_init_params {
        get_proc_address: Some(mpv::mpv_gl_get_proc_address),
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
        mpv::mpv_render_context_create(&mut render_ctx, handle, render_params.as_mut_ptr())
    };
    if rc < 0 || render_ctx.is_null() {
        let msg = mpv::error_message(rc);
        unsafe { mpv::mpv_terminate_destroy(handle) };
        record(
            Event::new(
                "mpv.error",
                pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
            )
            .with_message("mpv OpenGL 渲染上下文创建失败")
            .with_error(&msg)
            .with_location(concat!(file!(), ":", line!()))
            .with_context(json!({ "rc": rc })),
        );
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
        mpv::mpv_render_context_set_update_callback(
            render_ctx,
            Some(on_mpv_render_update),
            update_cb_ctx.cast(),
        );
    }

    crate::playback::observe_playback(handle);

    let mut client = HandlePtr::new(handle);
    if !inner.borrow().external_config_active {
        client.initial_shaders = initial_shaders;
    }
    let handle_arc = Arc::new(client);
    let pending_after_load = Arc::new(Mutex::new(PendingAfterLoads::default()));

    let event_handle = Arc::clone(&handle_arc);
    let event_alive = Arc::clone(&alive);
    let event_ctx = ctx.clone();
    let event_post_load = Arc::clone(&pending_after_load);

    let sessions = Arc::new(Mutex::new(HashMap::new()));
    let event_sessions = Arc::clone(&sessions);
    let event_thread = thread::Builder::new()
        .name("nexus-mpv-events".to_owned())
        .spawn(move || {
            run_mpv_event_loop(
                event_handle,
                event_alive,
                event_ctx,
                event_post_load,
                event_sessions,
                OutputTracker::opengl(),
            );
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
            "apiVersion": mpv::client_api_version_string(),
            "backend": "opengl",
        }),
    );
}

fn apply_load_request(live: &MpvLiveState, req: &LoadRequest, ctx: &ComponentContext) {
    apply_load_request_raw(
        &live.handle,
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
        let ticket = live.handle.gate.ticket();
        let flags = mpv::mpv_render_context_update(live.render_ctx.0);
        if (flags & MPV_RENDER_UPDATE_FRAME) != 0 || width > 0 {
            let present = ticket != 0
                && area.is_mapped()
                && area.width() > 0
                && area.height() > 0
                && flags & MPV_RENDER_UPDATE_FRAME != 0
                && mpv::has_next_frame(live.render_ctx.0);
            let rc = mpv::mpv_render_context_render(live.render_ctx.0, params.as_mut_ptr());
            if rc >= 0 && present {
                let gate = live.handle.gate.clone();
                glib::idle_add_local_once(move || {
                    gate.submit(ticket);
                });
            } else if rc < 0 {
                live.handle.gate.fail(ticket);
                nexus_diagnostics::record(nexus_diagnostics::Event::log(
                    "mpv",
                    "error",
                    mpv::error_message(rc),
                ));
            }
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
        mpv::mpv_render_context_set_update_callback(live.render_ctx.0, None, ptr::null_mut());
        mpv::mpv_render_context_free(live.render_ctx.0);
        mpv::mpv_wakeup(live.handle.raw);
    }

    if let Some(join) = live.event_thread.take() {
        let _ = join.join();
    }

    unsafe {
        mpv::mpv_terminate_destroy(live.handle.raw);
        if !live.update_cb_ctx.is_null() {
            drop(Box::from_raw(live.update_cb_ctx));
        }
    }
}
