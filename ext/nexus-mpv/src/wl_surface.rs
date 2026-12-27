//! Wayland `vo=gpu-next` (libplacebo) video surface embedded into GTK 4 via
//! `wl-proxy` + `gdk::DmabufTextureBuilder` + `gtk::GraphicsOffload`.
//!
//! Inspired by Tsukimi / Mutsumi: mpv renders natively with `vo=gpu-next` into
//! DMABUF frames intercepted by `wl-proxy`, which are presented zero-copy inside
//! a GTK 4 `Picture` wrapped in `GraphicsOffload`. PQ frames can instead go
//! directly to a color-managed Wayland subsurface underneath the controls.

#![cfg(target_os = "linux")]

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::os::fd::AsRawFd;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use gtk4::gdk::prelude::PaintableExt;
use gtk4::subclass::prelude::*;
use gtk4::{self as gtk, gdk, glib, prelude::*};
use nexus_diagnostics::{Event, record};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::{Value as JsonValue, json};

use crate::gl_surface::{
    HandlePtr, LoadRequest, PostLoadSelection, apply_load_request_raw, parse_load_request,
    run_mpv_event_loop,
};
use crate::hdr_plane::HdrPlane;
use crate::mpv_ffi::{
    self, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NONE, MPV_FORMAT_STRING,
    mpv_handle,
};
use crate::wl_proxy::{FrameCallbacks, SurfaceContentUpdate, SurfaceUpdate, WlProxySession};

pub(crate) unsafe fn configure_wayland_output(handle: *mut mpv_handle) {
    unsafe {
        let _ = mpv_ffi::set_option_str(handle, "vo", "gpu-next");
        let _ = mpv_ffi::set_option_str(handle, "gpu-context", "wayland");
        // Target-based hints can convert SDR to PQ on an HDR-capable display.
        let _ = mpv_ffi::set_option_str(handle, "target-colorspace-hint-mode", "source");
        // GTK owns the viewport. Let mpv letterbox inside the full DMA-BUF
        // instead of resizing its virtual window to the video's aspect.
        let _ = mpv_ffi::set_option_str(handle, "keepaspect-window", "no");
        let _ = mpv_ffi::set_option_str(handle, "keepaspect", "yes");
    }
}

/// Returns true when running on Wayland with GTK DMABUF texture support.
pub fn is_wayland_dmabuf_supported() -> bool {
    let has_wayland = std::env::var("WAYLAND_DISPLAY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if !has_wayland {
        return false;
    }
    let Some(display) = gdk::Display::default() else {
        return false;
    };
    display.dmabuf_formats().n_formats() > 0
}

fn collect_allowed_dmabuf_formats(display: &gdk::Display) -> HashSet<(u32, u64)> {
    let formats = display.dmabuf_formats();
    // GTK < 4.24 lacks memory-format mapping for 10-bit packed RGB formats.
    const PACKED_10BIT: &[u32] = &[
        0x30335241, // AR30
        0x30335258, // XR30
        0x30334241, // AB30
        0x30334258, // XB30
    ];
    let skip_packed_10bit = gtk::minor_version() < 24;
    (0..formats.n_formats())
        .map(|i| formats.format(i))
        .filter(|(fourcc, _)| !skip_packed_10bit || !PACKED_10BIT.contains(fourcc))
        .collect()
}

mod paintable_imp {
    use super::*;

    #[derive(Default)]
    pub struct DmabufPaintable {
        pub texture: RefCell<Option<gdk::Texture>>,
        pub(super) hdr: RefCell<Option<HdrPlane>>,
        pub hdr_unavailable: Cell<bool>,
        pub video_size: Cell<(i32, i32)>,
        pub frame_callbacks: RefCell<Vec<FrameCallbacks>>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for DmabufPaintable {
        const NAME: &'static str = "NexusDmabufPaintable";
        type Type = super::DmabufPaintable;
        type Interfaces = (gdk::Paintable,);
    }

    impl ObjectImpl for DmabufPaintable {
        fn dispose(&self) {
            self.hdr.take();
            self.texture.take();
            self.frame_callbacks.take();
        }
    }

    impl PaintableImpl for DmabufPaintable {
        fn intrinsic_width(&self) -> i32 {
            self.video_size.get().0
        }

        fn intrinsic_height(&self) -> i32 {
            self.video_size.get().1
        }

        fn snapshot(&self, snapshot: &gdk::Snapshot, width: f64, height: f64) {
            if let Some(texture) = self.texture.borrow().as_ref() {
                snapshot.append_texture(
                    texture,
                    &gtk::graphene::Rect::new(0.0, 0.0, width as f32, height as f32),
                );
            }
            let time_ms = (glib::monotonic_time() / 1_000) as u32;
            for cb in self.frame_callbacks.take() {
                cb.done(time_ms);
            }
        }
    }
}

glib::wrapper! {
    pub struct DmabufPaintable(ObjectSubclass<paintable_imp::DmabufPaintable>)
        @implements gdk::Paintable;
}

impl DmabufPaintable {
    pub fn new() -> Self {
        glib::Object::builder().build()
    }

    pub fn apply_update(&self, widget: &NexusVideoContainer, update: SurfaceUpdate) {
        let SurfaceUpdate {
            content,
            frame_callbacks,
        } = update;

        match content {
            SurfaceContentUpdate::Frame(frame) => {
                let size = (frame.width as i32, frame.height as i32);
                if self.imp().video_size.replace(size) != size {
                    self.invalidate_size();
                }
                if !frame.rec2100_pq {
                    self.imp().hdr.take();
                } else if self
                    .imp()
                    .hdr
                    .borrow()
                    .as_ref()
                    .is_some_and(|plane| !plane.supports(&frame))
                {
                    self.imp().hdr_unavailable.set(true);
                    self.imp().hdr.take();
                } else if !self.imp().hdr_unavailable.get()
                    && self.imp().hdr.borrow().is_none()
                    && widget.is_realized()
                {
                    let plane = HdrPlane::new(widget.upcast_ref(), &frame);
                    self.imp().hdr_unavailable.set(plane.is_none());
                    self.imp().hdr.replace(plane);
                }
                if let Some(plane) = self.imp().hdr.borrow_mut().as_mut() {
                    self.imp().texture.take();
                    plane.resize(widget.upcast_ref());
                    plane.present(frame);
                } else if let Some(display) = gdk::Display::default() {
                    let mut builder = gdk::DmabufTextureBuilder::new()
                        .set_display(&display)
                        .set_width(frame.width)
                        .set_height(frame.height)
                        .set_fourcc(frame.format)
                        .set_modifier(frame.modifier)
                        .set_n_planes(frame.planes.len() as u32);

                    if frame.rec2100_pq {
                        builder = builder.set_color_state(Some(&gdk::ColorState::rec2100_pq()));
                    }

                    for (i, plane) in frame.planes.iter().enumerate() {
                        builder = unsafe { builder.set_fd(i as u32, plane.fd.as_raw_fd()) }
                            .set_offset(i as u32, plane.offset)
                            .set_stride(i as u32, plane.stride);
                    }

                    if let Ok(texture) =
                        unsafe { builder.build_with_release_func(move || drop(frame)) }
                    {
                        self.imp().texture.replace(Some(texture));
                    }
                }
            }
            SurfaceContentUpdate::Clear => self.clear(),
            SurfaceContentUpdate::Unchanged => {}
        }

        if let Some(cb) = frame_callbacks {
            self.imp().frame_callbacks.borrow_mut().push(cb);
        }
        self.invalidate_contents();
    }

    pub fn clear(&self) {
        self.imp().hdr.take();
        self.imp().hdr_unavailable.set(false);
        self.imp().video_size.set((0, 0));
        self.imp().texture.take();
        let time_ms = (glib::monotonic_time() / 1_000) as u32;
        for cb in self.imp().frame_callbacks.take() {
            cb.done(time_ms);
        }
        self.invalidate_contents();
    }
}

mod container_imp {
    use super::*;

    #[derive(Default)]
    pub struct NexusVideoContainer {
        pub child: RefCell<Option<gtk::Widget>>,
        pub viewport_tx: RefCell<Option<flume::Sender<(i32, i32, f64)>>>,
        pub paintable: glib::WeakRef<DmabufPaintable>,
        pub last_viewport: Cell<(i32, i32, f64)>,
    }

    #[glib::object_subclass]
    impl ObjectSubclass for NexusVideoContainer {
        const NAME: &'static str = "NexusVideoContainer";
        type Type = super::NexusVideoContainer;
        type ParentType = gtk::Widget;

        fn class_init(klass: &mut Self::Class) {
            klass.set_layout_manager_type::<gtk::BinLayout>();
        }
    }

    impl ObjectImpl for NexusVideoContainer {
        fn dispose(&self) {
            if let Some(child) = self.child.borrow_mut().take() {
                child.unparent();
            }
            self.viewport_tx.borrow_mut().take();
        }
    }

    impl WidgetImpl for NexusVideoContainer {
        fn realize(&self) {
            self.parent_realize();
            let obj = self.obj();
            self.emit_viewport(obj.width(), obj.height());
        }

        fn snapshot(&self, snapshot: &gtk::Snapshot) {
            // BinLayout allocates the child directly, bypassing size_allocate.
            let obj = self.obj();
            self.emit_viewport(obj.width(), obj.height());
            if let Some(paintable) = self.paintable.upgrade()
                && let Some(plane) = paintable.imp().hdr.borrow_mut().as_mut()
            {
                plane.resize(obj.upcast_ref());
            }
            self.parent_snapshot(snapshot);
        }

        fn size_allocate(&self, width: i32, height: i32, baseline: i32) {
            self.parent_size_allocate(width, height, baseline);
            self.emit_viewport(width, height);
        }
    }

    impl NexusVideoContainer {
        pub fn emit_viewport(&self, width: i32, height: i32) {
            if width <= 0 || height <= 0 {
                return;
            }
            let scale = self
                .obj()
                .native()
                .and_then(|n| n.surface())
                .map(|s| s.scale())
                .unwrap_or_else(|| f64::from(self.obj().scale_factor().max(1)));
            let viewport = (width, height, scale);
            if self.last_viewport.replace(viewport) != viewport
                && let Some(tx) = self.viewport_tx.borrow().as_ref()
            {
                let _ = tx.send(viewport);
            }
        }
    }
}

glib::wrapper! {
    pub struct NexusVideoContainer(ObjectSubclass<container_imp::NexusVideoContainer>)
        @extends gtk::Widget,
        @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl NexusVideoContainer {
    pub fn new(child: &impl IsA<gtk::Widget>) -> Self {
        let obj: Self = glib::Object::builder().build();
        obj.set_hexpand(true);
        obj.set_vexpand(true);
        let child_widget = child.clone().upcast();
        child_widget.set_parent(&obj);
        obj.imp().child.replace(Some(child_widget));
        obj
    }

    pub fn set_viewport_sender(&self, tx: Option<flume::Sender<(i32, i32, f64)>>) {
        self.imp().viewport_tx.replace(tx);
        self.imp().last_viewport.set((0, 0, 0.0));
        self.imp().emit_viewport(self.width(), self.height());
    }
}

struct WaylandLiveState {
    handle: Arc<HandlePtr>,
    proxy: WlProxySession,
    alive: Arc<AtomicBool>,
    event_thread: Option<JoinHandle<()>>,
    pending_after_load: Arc<Mutex<Option<PostLoadSelection>>>,
    sessions: Arc<Mutex<HashMap<i64, u32>>>,
}

struct WaylandSurfaceInner {
    ctx: ComponentContext,
    paintable: DmabufPaintable,
    live: Option<WaylandLiveState>,
    pending_load: Option<LoadRequest>,
    hwdec: String,
    sub_fonts_dir: String,
    mpv_config_dir: String,
    initial_shaders: Vec<String>,
    external_config_active: bool,
}

pub struct MpvWaylandSurface {
    container: NexusVideoContainer,
    inner: Rc<RefCell<WaylandSurfaceInner>>,
}

impl MpvWaylandSurface {
    pub fn new(ctx: ComponentContext) -> Self {
        let paintable = DmabufPaintable::new();
        let picture = gtk::Picture::new();
        picture.set_hexpand(true);
        picture.set_vexpand(true);
        picture.set_content_fit(gtk::ContentFit::Contain);
        picture.set_paintable(Some(&paintable));

        let offload = gtk::GraphicsOffload::new(Some(&picture));
        offload.set_hexpand(true);
        offload.set_vexpand(true);

        let container = NexusVideoContainer::new(&offload);
        container.imp().paintable.set(Some(&paintable));
        let inner = Rc::new(RefCell::new(WaylandSurfaceInner {
            ctx,
            paintable,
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
            container.connect_realize(move |widget| {
                init_wayland_mpv_on_realize(widget, &inner_ref);
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            container.connect_unrealize(move |widget| {
                teardown_wayland_mpv(widget, &inner_ref);
            });
        }

        Self { container, inner }
    }

    fn execute_load(&self, req: LoadRequest) {
        let mut guard = self.inner.borrow_mut();
        if let Some(live) = guard.live.as_ref() {
            apply_load_request_raw(
                live.handle.0,
                &live.pending_after_load,
                &live.sessions,
                &req,
                &guard.ctx,
            );
        } else {
            guard.pending_load = Some(req);
        }
    }
}

impl Drop for MpvWaylandSurface {
    fn drop(&mut self) {
        teardown_wayland_mpv(&self.container, &self.inner);
    }
}

impl NativeComponent for MpvWaylandSurface {
    fn widget(&self) -> gtk::Widget {
        self.container.clone().upcast()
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
                let shaders = crate::gl_surface::parse_shader_list(value);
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
                let shaders = crate::gl_surface::parse_shader_list(args.get("shaders"));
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
                self.inner.borrow().paintable.clear();
            }
            _ => {}
        }
    }
}

fn with_live_handle<F: FnOnce(*mut mpv_handle)>(inner: &Rc<RefCell<WaylandSurfaceInner>>, f: F) {
    let guard = inner.borrow();
    if let Some(live) = guard.live.as_ref() {
        f(live.handle.0);
    }
}

fn init_wayland_mpv_on_realize(
    container: &NexusVideoContainer,
    inner: &Rc<RefCell<WaylandSurfaceInner>>,
) {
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

    let Some(display) = gdk::Display::default() else {
        ctx.emit("error", json!({ "code": "waylandDisplayFailed" }));
        return;
    };

    let allowed_formats = collect_allowed_dmabuf_formats(&display);
    let proxy_sid = pending_load.as_ref().map_or(0, |req| req.diagnostic_id);
    let Some(mut proxy) = WlProxySession::spawn_for_session(allowed_formats, proxy_sid) else {
        record(Event::new("mpv.proxy_init_failed", proxy_sid));
        ctx.emit("error", json!({ "code": "waylandProxyFailed" }));
        return;
    };


    mpv_ffi::ensure_c_numeric_locale();
    let handle = unsafe { mpv_ffi::mpv_create() };
    if handle.is_null() {
        record(Event::new(
            "mpv.error",
            pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
        ));
        ctx.emit("error", json!({ "code": "createPlayerFailed" }));
        return;
    }

    let custom_conf = mpv_ffi::resolve_mpv_conf_in_dir(&mpv_config_dir);
    let custom_conf = custom_conf.filter(|paths| paths.dir.is_dir());
    let is_external = custom_conf.is_some();
    inner.borrow_mut().external_config_active = is_external;
    let mut has_input_conf = false;

    unsafe {
        configure_wayland_output(handle);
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
        let _ = mpv_ffi::set_option_str(handle, "osc", "no");
        let _ = mpv_ffi::set_option_str(handle, "load-scripts", "no");
        let _ = mpv_ffi::set_option_str(
            handle,
            "osd-level",
            if has_input_conf { "1" } else { "0" },
        );
        mpv_ffi::configure_keyboard(handle, custom_conf.is_some());
    }

    if !proxy.arm_wayland_display() {
        record(Event::new("mpv.proxy_init_failed", proxy_sid));
        unsafe { mpv_ffi::mpv_terminate_destroy(handle) };
        ctx.emit("error", json!({ "code": "waylandProxyBusy" }));
        return;
    }
    container.set_viewport_sender(Some(proxy.viewport_tx.clone()));
    let init_rc = unsafe { mpv_ffi::mpv_initialize(handle) };
    if init_rc < 0 {
        container.set_viewport_sender(None);
        proxy.restore_wayland_display();
        let msg = mpv_ffi::error_message(init_rc);
        unsafe { mpv_ffi::mpv_terminate_destroy(handle) };
        record(Event::new(
            "mpv.error",
            pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
        ));
        ctx.emit("error", json!({ "code": "initFailed", "detail": msg }));
        return;
    }

    unsafe {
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

    let alive = Arc::new(AtomicBool::new(true));
    let frame_rx = proxy.frame_rx.clone();
    let frame_alive = Arc::clone(&alive);
    let widget_weak = container.downgrade();
    glib::spawn_future_local(async move {
        let mut first_frame = true;
        while let Ok(update) = frame_rx.recv_async().await {
            // A queued frame must not recreate a subsurface after unrealize.
            if !frame_alive.load(Ordering::Relaxed) {
                break;
            }
            let Some(widget) = widget_weak.upgrade() else { break };
            let Some(paintable) = widget.imp().paintable.upgrade() else { break };
            if first_frame && matches!(&update.content, SurfaceContentUpdate::Frame(_)) {
                record(Event::new("mpv.proxy_frame", proxy_sid));
                first_frame = false;
            }
            paintable.apply_update(&widget, update);
        }
    });

    let handle_arc = Arc::new(HandlePtr(handle));
    let pending_after_load = Arc::new(Mutex::new(None));
    let sessions = Arc::new(Mutex::new(HashMap::new()));

    let event_handle = Arc::clone(&handle_arc);
    let event_alive = Arc::clone(&alive);
    let event_ctx = ctx.clone();
    let event_post_load = Arc::clone(&pending_after_load);
    let event_sessions = Arc::clone(&sessions);
    let event_thread = thread::Builder::new()
        .name("nexus-mpv-wl-events".to_owned())
        .spawn(move || {
            run_mpv_event_loop(
                event_handle,
                event_alive,
                event_ctx,
                event_post_load,
                event_sessions,
            );
        })
        .ok();

    let live = WaylandLiveState {
        handle: handle_arc,
        proxy,
        alive,
        event_thread,
        pending_after_load,
        sessions,
    };

    if let Some(req) = pending_load {
        apply_load_request_raw(
            live.handle.0,
            &live.pending_after_load,
            &live.sessions,
            &req,
            &ctx,
        );
    }

    inner.borrow_mut().live = Some(live);
    ctx.emit(
        "ready",
        json!({
            "apiVersion": mpv_ffi::client_api_version_string(),
            "backend": "wayland-gpu-next",
        }),
    );
}

fn teardown_wayland_mpv(
    container: &NexusVideoContainer,
    inner: &Rc<RefCell<WaylandSurfaceInner>>,
) {
    container.set_viewport_sender(None);
    let (live, paintable) = {
        let mut guard = inner.borrow_mut();
        (guard.live.take(), guard.paintable.clone())
    };
    // Complete pending Wayland frame callbacks and drop DMABUF texture immediately
    // so mpv's VO cannot stall waiting on GTK's main thread.
    paintable.clear();

    let Some(mut live) = live else {
        return;
    };

    live.alive.store(false, Ordering::SeqCst);
    // Restore original WAYLAND_DISPLAY on the main thread before spawning background cleanup.
    live.proxy.restore_wayland_display();

    let _ = thread::Builder::new()
        .name("nexus-mpv-teardown".to_owned())
        .spawn(move || {
            unsafe {
                mpv_ffi::mpv_wakeup(live.handle.0);
            }
            if let Some(join) = live.event_thread.take() {
                let _ = join.join();
            }
            // Shut down the Wayland proxy right before terminating mpv so any blocked
            // Wayland roundtrip in vo=gpu-next unblocks immediately.
            live.proxy.shutdown();
            unsafe {
                mpv_ffi::mpv_terminate_destroy(live.handle.0);
            }
        });
}
