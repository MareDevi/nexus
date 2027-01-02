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

use super::hdr_plane::HdrPlane;
use super::output::{
    CompositorColorFeedback, FrameOutputState, OutputTracker, bit_depth_for_drm_fourcc,
};
use super::wl_proxy::{FrameCallbacks, SurfaceContentUpdate, SurfaceUpdate, WlProxySession};
use crate::mpv::{
    self, MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64, MPV_FORMAT_NONE, MPV_FORMAT_STRING,
    mpv_handle,
};
use crate::playback::{
    HandlePtr, LoadRequest, PendingAfterLoads, SessionTag, apply_load_request_raw,
    parse_load_request, run_mpv_event_loop,
};

pub(crate) unsafe fn configure_wayland_output(handle: *mut mpv_handle) {
    unsafe {
        let _ = mpv::set_option_str(handle, "vo", "gpu-next");
        // Prefer Vulkan for 10-bit/16-bit HDR swapchains, falling back to EGL.
        let _ = mpv::set_option_str(handle, "gpu-context", "waylandvk,wayland");
        // Target-based hints can convert SDR to PQ on an HDR-capable display.
        let _ = mpv::set_option_str(handle, "target-colorspace-hint-mode", "source");
        // GTK owns the viewport. Let mpv letterbox inside the full DMA-BUF
        // instead of resizing its virtual window to the video's aspect.
        let _ = mpv::set_option_str(handle, "keepaspect-window", "no");
        let _ = mpv::set_option_str(handle, "keepaspect", "yes");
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
        pub clear_texture: RefCell<Option<gdk::Texture>>,
        pub(super) hdr: RefCell<Option<HdrPlane>>,
        pub hdr_unavailable: Cell<bool>,
        pub(super) output_state: Arc<Mutex<FrameOutputState>>,
        pub video_size: Cell<(i32, i32)>,
        pub frame_callbacks: RefCell<Vec<FrameCallbacks>>,
        pub(super) pending_frame: RefCell<Option<(Arc<crate::playback_gate::Gate>, u64)>>,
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
            self.clear_texture.take();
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
            } else if self.hdr.borrow().is_some() && width > 0.0 && height > 0.0 {
                // Keep a non-empty transparent render node while the Wayland HDR
                // underlay is active so GSK still clears and commits the parent
                // wl_surface after overlaid OSD controls unmount.
                let mut clear = self.clear_texture.borrow_mut();
                let texture = clear.get_or_insert_with(|| {
                    gdk::MemoryTexture::new(
                        1,
                        1,
                        gdk::MemoryFormat::R8g8b8a8Premultiplied,
                        &glib::Bytes::from_static(&[0, 0, 0, 0]),
                        4,
                    )
                    .upcast()
                });
                snapshot.append_texture(texture, &gtk::graphene::Rect::new(0.0, 0.0, 1.0, 1.0));
            }
            // Do not release playback just because GTK imported a DMA-BUF.
            // Hidden widgets only snapshot the pending image after being mapped.
            if width > 0.0
                && height > 0.0
                && let Some((gate, ticket)) = self.pending_frame.take()
            {
                gate.submit(ticket);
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

    pub fn apply_update(&self, widget: &NexusVideoContainer, update: SurfaceUpdate) -> bool {
        let mut presented = false;
        let SurfaceUpdate {
            ticket: _,
            content,
            frame_callbacks,
        } = update;

        match content {
            SurfaceContentUpdate::Frame(frame) => {
                let rec2100_pq = frame.rec2100_pq;
                let bit_depth = bit_depth_for_drm_fourcc(frame.format, rec2100_pq);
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
                let mut compositor_feedback = CompositorColorFeedback::default();
                if let Some(plane) = self.imp().hdr.borrow_mut().as_mut() {
                    self.imp().texture.take();
                    plane.resize(widget.upcast_ref());
                    plane.present(frame);
                    compositor_feedback = plane.poll_feedback();
                    presented = true;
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
                        presented = true;
                    }
                }
                if presented {
                    let mut guard = self
                        .imp()
                        .output_state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    guard.presented = true;
                    guard.rec2100_pq = rec2100_pq;
                    guard.bit_depth = bit_depth;
                    guard.compositor_feedback = compositor_feedback;
                }
            }
            SurfaceContentUpdate::Clear => self.clear(),
            SurfaceContentUpdate::Unchanged => {}
        }

        if let Some(cb) = frame_callbacks {
            self.imp().frame_callbacks.borrow_mut().push(cb);
        }
        self.invalidate_contents();
        presented
    }

    pub fn clear(&self) {
        self.imp().pending_frame.take();
        self.imp().hdr.take();
        self.imp().hdr_unavailable.set(false);
        {
            let mut guard = self
                .imp()
                .output_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *guard = FrameOutputState::default();
        }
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
                let feedback = plane.poll_feedback();
                paintable
                    .imp()
                    .output_state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .compositor_feedback = feedback;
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
    pending_after_load: Arc<Mutex<PendingAfterLoads>>,
    sessions: Arc<Mutex<HashMap<i64, SessionTag>>>,
}

struct WaylandSurfaceInner {
    ctx: ComponentContext,
    paintable: DmabufPaintable,
    live: Option<WaylandLiveState>,
    pending_load: Option<LoadRequest>,
    hwdec: String,
    cache_max_mb: u64,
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
            cache_max_mb: crate::playback::DEFAULT_CACHE_MAX_MB,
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
                &live.handle,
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
                        let _ = unsafe { mpv::set_property_str(live.handle.raw, "hwdec", hwdec) };
                    }
                }
            }
            "cacheMaxMb" => {
                let max_mb = crate::playback::sanitize_cache_max_mb(value);
                let mut guard = self.inner.borrow_mut();
                guard.cache_max_mb = max_mb;
                if let Some(live) = guard.live.as_ref() {
                    let (max_bytes, max_back_bytes) = crate::playback::demuxer_cache_limits(max_mb);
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
                let shaders = crate::playback::parse_shader_list(value);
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
                let shaders = crate::playback::parse_shader_list(args.get("shaders"));
                let mut guard = self.inner.borrow_mut();
                if guard.external_config_active {
                    return;
                }
                if let Some(live) = guard.live.as_ref() {
                    live.handle.queue_shaders(shaders.clone());
                }
                guard.initial_shaders = shaders;
            }
            "stop" => {
                with_live_handle(&self.inner, |h| {
                    crate::playback::playback_command(h, name, args);
                });
                self.inner.borrow().paintable.clear();
            }
            _ => with_live_handle(&self.inner, |h| {
                crate::playback::playback_command(h, name, args)
            }),
        }
    }
}

fn with_live_handle<F: FnOnce(&HandlePtr)>(inner: &Rc<RefCell<WaylandSurfaceInner>>, f: F) {
    let guard = inner.borrow();
    if let Some(live) = guard.live.as_ref() {
        f(&live.handle);
    }
}

fn init_wayland_mpv_on_realize(
    container: &NexusVideoContainer,
    inner: &Rc<RefCell<WaylandSurfaceInner>>,
) {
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

    mpv::ensure_c_numeric_locale();
    let handle = unsafe { mpv::mpv_create() };
    if handle.is_null() {
        record(Event::new(
            "mpv.error",
            pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
        ));
        ctx.emit("error", json!({ "code": "createPlayerFailed" }));
        return;
    }

    let custom_conf = mpv::resolve_mpv_conf_in_dir(&mpv_config_dir);
    let custom_conf = custom_conf.filter(|paths| paths.dir.is_dir());
    let is_external = custom_conf.is_some();
    inner.borrow_mut().external_config_active = is_external;
    let mut has_input_conf = false;

    let (max_bytes, max_back_bytes) = crate::playback::demuxer_cache_limits(cache_max_mb);

    unsafe {
        configure_wayland_output(handle);
        let _ = mpv::set_option_str(handle, "hwdec", &hwdec);
        let _ = mpv::set_option_str(handle, "sub-ass", "yes");
        let _ = mpv::set_option_str(handle, "embeddedfonts", "yes");
        if !sub_fonts_dir.trim().is_empty() {
            let _ = mpv::set_option_str(handle, "sub-fonts-dir", sub_fonts_dir.trim());
        }
        let _ = mpv::set_option_str(handle, "keep-open", "yes");
        let _ = mpv::set_option_str(handle, "audio-client-name", "Nexus");
        let _ = mpv::set_option_str(handle, "demuxer-max-bytes", &max_bytes);
        let _ = mpv::set_option_str(handle, "demuxer-max-back-bytes", &max_back_bytes);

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
            mpv::configure_shader_cache(handle, "gpu-next");
        }
        let _ = mpv::set_option_str(handle, "osc", "no");
        let _ = mpv::set_option_str(handle, "load-scripts", "no");
        let _ = mpv::set_option_str(handle, "ytdl", "no");
        let _ = mpv::set_option_str(handle, "osd-level", if has_input_conf { "1" } else { "0" });
        mpv::configure_keyboard(handle, custom_conf.is_some());
    }

    if !proxy.arm_wayland_display() {
        record(Event::new("mpv.proxy_init_failed", proxy_sid));
        unsafe { mpv::mpv_terminate_destroy(handle) };
        ctx.emit("error", json!({ "code": "waylandProxyBusy" }));
        return;
    }
    container.set_viewport_sender(Some(proxy.viewport_tx.clone()));
    let init_rc = unsafe { mpv::mpv_initialize(handle) };
    if init_rc < 0 {
        container.set_viewport_sender(None);
        proxy.restore_wayland_display();
        let msg = mpv::error_message(init_rc);
        unsafe { mpv::mpv_terminate_destroy(handle) };
        record(Event::new(
            "mpv.error",
            pending_load.as_ref().map_or(0, |req| req.diagnostic_id),
        ));
        ctx.emit("error", json!({ "code": "initFailed", "detail": msg }));
        return;
    }

    unsafe {
        let _ = mpv::set_property_str(handle, "osc", "no");
        let _ = mpv::set_property_str(handle, "osd-level", if has_input_conf { "1" } else { "0" });
        if !is_external && !initial_shaders.is_empty() {
            match mpv::resolve_builtin_shaders_dir() {
                Some(dir) => {
                    if let Err(err) = mpv::apply_builtin_shaders(handle, &dir, &initial_shaders) {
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

    let alive = Arc::new(AtomicBool::new(true));
    let feedback_alive = Arc::clone(&alive);
    let feedback_widget = container.downgrade();
    glib::timeout_add_local(std::time::Duration::from_millis(250), move || {
        if !feedback_alive.load(Ordering::Relaxed) {
            return glib::ControlFlow::Break;
        }
        let Some(widget) = feedback_widget.upgrade() else {
            return glib::ControlFlow::Break;
        };
        if let Some(paintable) = widget.imp().paintable.upgrade()
            && let Some(plane) = paintable.imp().hdr.borrow_mut().as_mut()
        {
            let feedback = plane.poll_feedback();
            paintable
                .imp()
                .output_state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .compositor_feedback = feedback;
        }
        glib::ControlFlow::Continue
    });
    let mut client = HandlePtr::new(handle);
    client.gate = proxy.gate.clone();
    if !is_external {
        client.initial_shaders = initial_shaders;
    }
    let handle_arc = Arc::new(client);
    let frame_gate = handle_arc.gate.clone();
    let frame_rx = proxy.frame_rx.clone();
    let frame_alive = Arc::clone(&alive);
    let widget_weak = container.downgrade();
    glib::spawn_future_local(async move {
        while let Ok(update) = frame_rx.recv_async().await {
            // A queued frame must not recreate a subsurface after unrealize.
            if !frame_alive.load(Ordering::Relaxed) {
                break;
            }
            let Some(widget) = widget_weak.upgrade() else {
                break;
            };
            let Some(paintable) = widget.imp().paintable.upgrade() else {
                break;
            };
            let ticket = update.ticket;
            let is_frame = matches!(&update.content, SurfaceContentUpdate::Frame(_));
            if paintable.apply_update(&widget, update) && ticket != 0 {
                paintable
                    .imp()
                    .pending_frame
                    .replace(Some((frame_gate.clone(), ticket)));
            } else if is_frame && ticket != 0 {
                frame_gate.fail(ticket);
            }
        }
    });

    let pending_after_load = Arc::new(Mutex::new(PendingAfterLoads::default()));
    let sessions = Arc::new(Mutex::new(HashMap::new()));

    let event_handle = Arc::clone(&handle_arc);
    let event_alive = Arc::clone(&alive);
    let event_ctx = ctx.clone();
    let event_post_load = Arc::clone(&pending_after_load);
    let event_sessions = Arc::clone(&sessions);
    let event_output =
        OutputTracker::wayland(Arc::clone(&inner.borrow().paintable.imp().output_state));
    let event_thread = thread::Builder::new()
        .name("nexus-mpv-wl-events".to_owned())
        .spawn(move || {
            run_mpv_event_loop(
                event_handle,
                event_alive,
                event_ctx,
                event_post_load,
                event_sessions,
                event_output,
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
            &live.handle,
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
            "apiVersion": mpv::client_api_version_string(),
            "backend": "wayland-gpu-next",
        }),
    );
}

fn finish_wayland_teardown(mut live: WaylandLiveState) {
    unsafe {
        mpv::mpv_wakeup(live.handle.raw);
    }
    if let Some(join) = live.event_thread.take() {
        let _ = join.join();
    }
    // Shut down the Wayland proxy right before terminating mpv so any blocked
    // Wayland roundtrip in vo=gpu-next unblocks immediately.
    live.proxy.shutdown();
    unsafe {
        mpv::mpv_terminate_destroy(live.handle.raw);
    }
}

fn teardown_wayland_mpv(container: &NexusVideoContainer, inner: &Rc<RefCell<WaylandSurfaceInner>>) {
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

    let cleanup = Arc::new(Mutex::new(Some(live)));
    let worker_cleanup = Arc::clone(&cleanup);
    match thread::Builder::new()
        .name("nexus-mpv-teardown".to_owned())
        .spawn(move || {
            let live = worker_cleanup
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .take();
            if let Some(live) = live {
                finish_wayland_teardown(live);
            }
        }) {
        Ok(_) => {}
        Err(err) => {
            record(Event::log(
                "mpv",
                "error",
                format!("Wayland teardown worker failed to start: {err}"),
            ));
            let live = cleanup.lock().unwrap_or_else(|err| err.into_inner()).take();
            if let Some(live) = live {
                finish_wayland_teardown(live);
            }
        }
    }
}

#[cfg(test)]
mod vulkan_probe_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    #[ignore = "requires live Wayland + Vulkan display; run with --ignored --nocapture"]
    fn waylandvk_delivers_high_bit_depth_pq_frame_through_wl_proxy() {
        if std::env::var("WAYLAND_DISPLAY").is_err() {
            return;
        }
        gtk::init().expect("gtk init");
        let display = gdk::Display::default().expect("gdk display");
        let allowed = collect_allowed_dmabuf_formats(&display);
        assert!(!allowed.is_empty(), "no dmabuf formats advertised by GTK");

        let mut proxy = WlProxySession::spawn_for_session(allowed, 0).expect("spawn wl-proxy");
        assert!(proxy.arm_wayland_display());
        let _ = proxy.viewport_tx.send((640, 360, 1.0));

        mpv::ensure_c_numeric_locale();
        let handle = unsafe { mpv::mpv_create() };
        assert!(!handle.is_null());
        unsafe {
            configure_wayland_output(handle);
            let _ = mpv::set_option_str(handle, "ao", "null");
            let _ = mpv::set_option_str(handle, "idle", "yes");
            let rc = mpv::mpv_initialize(handle);
            assert!(rc >= 0, "mpv_initialize failed: {}", mpv::error_message(rc));
            mpv::run_command(
                handle,
                &[
                    "loadfile",
                    "av://lavfi:color=c=gray:s=320x180:d=2,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
                ],
            )
            .expect("load synthetic PQ HDR video");
        }

        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        let mut pq_frames = 0u32;
        let mut resized_frame = false;
        let mut depth = 0;
        let mut fourcc_str = String::new();
        while std::time::Instant::now() < deadline {
            let Ok(update) = proxy.frame_rx.recv_deadline(deadline) else {
                break;
            };
            if let Some(cb) = update.frame_callbacks {
                cb.done((glib::monotonic_time() / 1000) as u32);
            }
            if let SurfaceContentUpdate::Frame(frame) = update.content {
                let bytes = frame.format.to_le_bytes();
                fourcc_str = String::from_utf8_lossy(&bytes).into_owned();
                depth = bit_depth_for_drm_fourcc(frame.format, frame.rec2100_pq);
                if pq_frames == 0 {
                    eprintln!(
                        "waylandvk frame: {}x{} fourcc={} modifier={:#x} rec2100_pq={} depth={}",
                        frame.width,
                        frame.height,
                        fourcc_str,
                        frame.modifier,
                        frame.rec2100_pq,
                        depth
                    );
                }
                if frame.rec2100_pq {
                    pq_frames += 1;
                    if pq_frames == 5 {
                        let _ = proxy.viewport_tx.send((800, 450, 1.0));
                    }
                    if pq_frames >= 8 && frame.width == 800 && frame.height == 450 {
                        resized_frame = true;
                        break;
                    }
                }
            }
        }

        proxy.shutdown();
        unsafe { mpv::mpv_terminate_destroy(handle) };

        assert!(
            pq_frames >= 8,
            "expected continuous rec2100_pq frames, got {pq_frames}"
        );
        assert!(resized_frame, "expected resized 800x450 waylandvk frame");
        assert!(
            depth >= 10,
            "expected >= 10-bit PQ frame from waylandvk, got {depth}-bit ({fourcc_str})"
        );
    }
}
