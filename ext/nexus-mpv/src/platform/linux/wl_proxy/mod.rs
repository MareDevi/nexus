//! Per-instance Wayland protocol proxy for embedding `mpv` (`vo=gpu-next`) inside GTK 4
//! via `zwp_linux_dmabuf_v1` -> `gdk::DmabufTextureBuilder` -> `gtk::GraphicsOffload`.

#![cfg(target_os = "linux")]

mod color;
mod dmabuf;
mod drm;
mod surface;
mod xdg;

use nexus_diagnostics::{Event, record};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::os::fd::OwnedFd;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

use wl_proxy::baseline::Baseline;
use wl_proxy::client::ClientHandler;
use wl_proxy::global_mapper::GlobalMapper;
use wl_proxy::object::{Object, ObjectCoreApi, ObjectRcUtils};
use wl_proxy::protocols::ObjectInterface;
use wl_proxy::protocols::color_management_v1::wp_color_manager_v1::WpColorManagerV1;
use wl_proxy::protocols::drm::wl_drm::WlDrm;
use wl_proxy::protocols::fractional_scale_v1::wp_fractional_scale_manager_v1::WpFractionalScaleManagerV1;
use wl_proxy::protocols::fractional_scale_v1::wp_fractional_scale_v1::WpFractionalScaleV1;
use wl_proxy::protocols::linux_dmabuf_v1::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1;
use wl_proxy::protocols::viewporter::wp_viewporter::WpViewporter;
use wl_proxy::protocols::wayland::wl_callback::WlCallback;
use wl_proxy::protocols::wayland::wl_compositor::WlCompositor;
use wl_proxy::protocols::wayland::wl_display::{WlDisplay, WlDisplayHandler};
use wl_proxy::protocols::wayland::wl_registry::{WlRegistry, WlRegistryHandler};
use wl_proxy::protocols::wayland::wl_subcompositor::WlSubcompositor;
use wl_proxy::protocols::wayland::wl_surface::WlSurface;
use wl_proxy::protocols::xdg_shell::xdg_wm_base::XdgWmBase;
use wl_proxy::state::State;

use self::dmabuf::{BufferInfo, DmabufHandler};
use self::drm::DrmHandler;
use self::surface::{
    CompositorHandler, FractionalScaleManagerHandler, SubcompositorHandler, ViewporterHandler,
};
use self::xdg::{ToplevelEntry, WmBaseHandler};

pub enum ProxyEvent {
    ReleaseBuffer(u64),
    FrameDone {
        callback_batch_id: u64,
        time_ms: u32,
    },
    Shutdown,
}

pub struct FrameCallbacks {
    callback_batch_id: u64,
    event_tx: flume::Sender<ProxyEvent>,
}

impl FrameCallbacks {
    pub fn done(self, time_ms: u32) {
        let _ = self.event_tx.send(ProxyEvent::FrameDone {
            callback_batch_id: self.callback_batch_id,
            time_ms,
        });
    }
}

pub struct DmabufPlane {
    pub fd: OwnedFd,
    pub offset: u32,
    pub stride: u32,
}

pub struct DmabufFrame {
    pub width: u32,
    pub height: u32,
    pub format: u32,
    pub modifier: u64,
    pub planes: Vec<DmabufPlane>,
    pub rec2100_pq: bool,
    buffer_id: u64,
    event_tx: flume::Sender<ProxyEvent>,
}

impl Drop for DmabufFrame {
    fn drop(&mut self) {
        let _ = self
            .event_tx
            .send(ProxyEvent::ReleaseBuffer(self.buffer_id));
    }
}

pub enum SurfaceContentUpdate {
    Unchanged,
    Frame(DmabufFrame),
    Clear,
}

pub struct SurfaceUpdate {
    pub ticket: u64,
    pub content: SurfaceContentUpdate,
    pub frame_callbacks: Option<FrameCallbacks>,
}

static REAL_WAYLAND_DISPLAY: OnceLock<String> = OnceLock::new();
static DISPLAY_IN_USE: AtomicBool = AtomicBool::new(false);

struct DisplayEnvironment {
    display: Option<OsString>,
    socket: Option<OsString>,
}

static PROXY_SEQ: AtomicU64 = AtomicU64::new(1);

fn real_wayland_display() -> Option<String> {
    if let Some(cached) = REAL_WAYLAND_DISPLAY.get() {
        return Some(cached.clone());
    }
    let val = std::env::var("WAYLAND_DISPLAY").ok()?;
    let trimmed = val.trim();
    if trimmed.is_empty() || trimmed.starts_with("nexus-mpv-") {
        return None;
    }
    let owned = trimmed.to_owned();
    let _ = REAL_WAYLAND_DISPLAY.set(owned.clone());
    Some(owned)
}

/// Handle to a live per-player `wl-proxy` Unix socket server.
pub struct WlProxySession {
    pub gate: Arc<crate::playback_gate::Gate>,
    pub frame_rx: flume::Receiver<SurfaceUpdate>,
    pub viewport_tx: flume::Sender<(i32, i32, f64)>,
    event_tx: flume::Sender<ProxyEvent>,
    socket_name: String,
    socket_path: PathBuf,
    previous: Option<DisplayEnvironment>,
    #[cfg_attr(not(test), allow(dead_code))]
    listener_thread: Option<thread::JoinHandle<()>>,
}

impl WlProxySession {
    /// Spawns a new `wl-proxy` listener bound at `$XDG_RUNTIME_DIR/nexus-mpv-<pid>-<seq>.sock`,
    /// forwarding to the real `WAYLAND_DISPLAY`. Supports multiple Wayland connections from mpv/EGL.
    #[cfg(test)]
    pub fn spawn(allowed_formats: HashSet<(u32, u64)>) -> Option<Self> {
        Self::spawn_for_session(allowed_formats, 0)
    }

    pub fn spawn_for_session(allowed_formats: HashSet<(u32, u64)>, sid: u32) -> Option<Self> {
        let upstream = real_wayland_display()?;
        let runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok()?;
        if runtime_dir.trim().is_empty() {
            return None;
        }
        let seq = PROXY_SEQ.fetch_add(1, Ordering::Relaxed);
        let socket_name = format!("nexus-mpv-{}-{seq}.sock", std::process::id());
        let socket_path = PathBuf::from(&runtime_dir).join(&socket_name);
        let _ = std::fs::remove_file(&socket_path);

        let std_listener = std::os::unix::net::UnixListener::bind(&socket_path).ok()?;
        let _ = std_listener.set_nonblocking(true);

        let gate = Arc::new(crate::playback_gate::Gate::default());
        let worker_gate = gate.clone();
        let (frame_tx, frame_rx) = flume::unbounded::<SurfaceUpdate>();
        let (viewport_tx, viewport_rx) = flume::unbounded::<(i32, i32, f64)>();
        let (event_tx, event_rx) = flume::unbounded::<ProxyEvent>();
        let worker_event_tx = event_tx.clone();
        let allowed = Arc::new(allowed_formats);

        let listener_thread = thread::Builder::new()
            .name("nexus-wl-proxy".to_owned())
            .spawn(move || {
                serve_listener(
                    sid,
                    std_listener,
                    upstream,
                    allowed,
                    worker_gate,
                    frame_tx,
                    viewport_rx,
                    worker_event_tx,
                    event_rx,
                );
                record(Event::new("mpv.proxy_closed", sid));
            })
            .ok()?;

        Some(Self {
            gate,
            frame_rx,
            viewport_tx,
            event_tx,
            socket_name,
            socket_path,
            previous: None,
            listener_thread: Some(listener_thread),
        })
    }

    /// Points `WAYLAND_DISPLAY` at this proxy socket so all `mpv` / `EGL` Wayland connections
    /// route through `wl-proxy` instead of opening an external compositor window.
    pub fn arm_wayland_display(&mut self) -> bool {
        if self.previous.is_some() {
            return true;
        }
        if DISPLAY_IN_USE.swap(true, Ordering::AcqRel) {
            return false;
        }
        self.previous = Some(DisplayEnvironment {
            display: std::env::var_os("WAYLAND_DISPLAY"),
            socket: std::env::var_os("WAYLAND_SOCKET"),
        });
        unsafe {
            std::env::remove_var("WAYLAND_SOCKET");
            std::env::set_var("WAYLAND_DISPLAY", &self.socket_name);
        }
        true
    }

    pub fn restore_wayland_display(&mut self) {
        let Some(previous) = self.previous.take() else {
            return;
        };
        for (key, value) in [
            ("WAYLAND_DISPLAY", previous.display),
            ("WAYLAND_SOCKET", previous.socket),
        ] {
            unsafe {
                match value {
                    Some(value) => std::env::set_var(key, value),
                    None => std::env::remove_var(key),
                }
            }
        }
        DISPLAY_IN_USE.store(false, Ordering::Release);
    }

    pub fn shutdown(&mut self) {
        self.restore_wayland_display();
        let _ = self.event_tx.send(ProxyEvent::Shutdown);
        let _ = std::fs::remove_file(&self.socket_path);
    }

    /// Waits for the listener thread to observe shutdown and joins it within
    /// `timeout`. Returns `false` when the listener is still alive (leaked).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn join_listener(&mut self, timeout: std::time::Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while self
            .listener_thread
            .as_ref()
            .is_some_and(|handle| !handle.is_finished())
        {
            if std::time::Instant::now() >= deadline {
                return false;
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
        if let Some(handle) = self.listener_thread.take() {
            let _ = handle.join();
        }
        true
    }
}

impl Drop for WlProxySession {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub(crate) struct SharedState {
    pub gate: Arc<crate::playback_gate::Gate>,
    pub buffer_info: HashMap<u64, BufferInfo>,
    pub allowed_formats: Arc<HashSet<(u32, u64)>>,
    pub frame_tx: flume::Sender<SurfaceUpdate>,
    pub event_tx: flume::Sender<ProxyEvent>,
    pub frame_callbacks: HashMap<u64, Vec<Rc<WlCallback>>>,
    pub next_callback_batch_id: u64,
    pub toplevels: Vec<ToplevelEntry>,
    pub configure_serial: u32,
    pub viewport: Option<(i32, i32)>,
    pub fractional_scales: Vec<Rc<WpFractionalScaleV1>>,
    pub surfaces: Vec<Rc<WlSurface>>,
    pub current_scale: Mutex<f64>,
}

impl SharedState {
    fn configure_toplevels(&mut self, width: i32, height: i32) {
        self.viewport = Some((width, height));
        for entry in &self.toplevels {
            entry.toplevel.send_configure(width, height, &[]);
            entry.xdg_surface.send_configure(self.configure_serial);
            self.configure_serial = self.configure_serial.wrapping_add(1);
        }
    }

    fn update_fractional_scales(&mut self, scale_120: u32) {
        for scale in &self.fractional_scales {
            scale.send_preferred_scale(scale_120);
        }
        let buffer_scale = (scale_120 as f64 / 120.0).ceil() as i32;
        for surface in &self.surfaces {
            if surface.version() >= 6 {
                surface.send_preferred_buffer_scale(buffer_scale);
            }
        }
    }
}

struct DisplayHandler {
    state: Rc<RefCell<SharedState>>,
}

impl WlDisplayHandler for DisplayHandler {
    fn handle_get_registry(&mut self, slf: &Rc<WlDisplay>, registry: &Rc<WlRegistry>) {
        slf.send_get_registry(registry);

        let mut mapper = GlobalMapper::default();
        let xdg_wm_base_client_name =
            mapper.add_synthetic_global(registry, ObjectInterface::XdgWmBase, 4);
        let viewporter_client_name =
            mapper.add_synthetic_global(registry, ObjectInterface::WpViewporter, 1);
        let fractional_scale_manager_client_name =
            mapper.add_synthetic_global(registry, ObjectInterface::WpFractionalScaleManagerV1, 1);

        registry.set_handler(RegistryHandler {
            mapper,
            state: Rc::clone(&self.state),
            xdg_wm_base_client_name,
            viewporter_client_name,
            fractional_scale_manager_client_name,
        });
    }
}

struct RegistryHandler {
    mapper: GlobalMapper,
    state: Rc<RefCell<SharedState>>,
    xdg_wm_base_client_name: u32,
    viewporter_client_name: u32,
    fractional_scale_manager_client_name: u32,
}

impl WlRegistryHandler for RegistryHandler {
    fn handle_global(
        &mut self,
        slf: &Rc<WlRegistry>,
        name: u32,
        interface: ObjectInterface,
        version: u32,
    ) {
        if interface == ObjectInterface::XdgWmBase
            || interface == ObjectInterface::WpViewporter
            || interface == ObjectInterface::WpFractionalScaleManagerV1
        {
            self.mapper.ignore_global(name);
        } else if interface == ObjectInterface::ZwpLinuxDmabufV1 {
            self.mapper
                .forward_global(slf, name, interface, version.min(4));
        } else {
            self.mapper.forward_global(slf, name, interface, version);
        }
    }

    fn handle_global_remove(&mut self, slf: &Rc<WlRegistry>, name: u32) {
        self.mapper.forward_global_remove(slf, name);
    }

    fn handle_bind(&mut self, slf: &Rc<WlRegistry>, name: u32, id: Rc<dyn Object>) {
        if name == self.xdg_wm_base_client_name {
            let wm_base = id.downcast::<XdgWmBase>();
            wm_base.set_forward_to_server(false);
            wm_base.set_handler(WmBaseHandler {
                state: Rc::clone(&self.state),
            });
        } else if name == self.viewporter_client_name {
            let viewporter = id.downcast::<WpViewporter>();
            viewporter.set_forward_to_server(false);
            viewporter.set_handler(ViewporterHandler);
        } else if name == self.fractional_scale_manager_client_name {
            let manager = id.downcast::<WpFractionalScaleManagerV1>();
            manager.set_forward_to_server(false);
            manager.set_handler(FractionalScaleManagerHandler {
                state: Rc::clone(&self.state),
            });
        } else {
            let compositor = id.try_downcast::<WlCompositor>();
            let subcompositor = id.try_downcast::<WlSubcompositor>();
            let dmabuf = id.try_downcast::<ZwpLinuxDmabufV1>();
            let drm = id.try_downcast::<WlDrm>();

            self.mapper.forward_bind(slf, name, &id);

            if let Some(manager) = id.try_downcast::<WpColorManagerV1>() {
                manager.set_handler(color::ColorManager);
            } else if let Some(compositor) = compositor {
                compositor.set_handler(CompositorHandler {
                    state: Rc::clone(&self.state),
                });
            } else if let Some(subcompositor) = subcompositor {
                subcompositor.set_handler(SubcompositorHandler);
            } else if let Some(dmabuf) = dmabuf {
                dmabuf.set_handler(DmabufHandler {
                    state: Rc::clone(&self.state),
                });
            } else if let Some(drm) = drm {
                drm.set_handler(DrmHandler {
                    state: Rc::clone(&self.state),
                });
            }
        }
    }
}

struct ClientHandlerImpl;

impl ClientHandler for ClientHandlerImpl {
    fn disconnected(self: Box<Self>) {}
}

fn handle_proxy_event(shared: &Rc<RefCell<SharedState>>, event: ProxyEvent) -> bool {
    match event {
        ProxyEvent::ReleaseBuffer(buffer_id) => {
            let shared = shared.borrow();
            if let Some(info) = shared.buffer_info.get(&buffer_id) {
                info.buffer.send_release();
            }
            true
        }
        ProxyEvent::FrameDone {
            callback_batch_id,
            time_ms,
        } => {
            if let Some(callbacks) = shared
                .borrow_mut()
                .frame_callbacks
                .remove(&callback_batch_id)
            {
                for callback in callbacks {
                    callback.send_done(time_ms);
                    callback.delete_id();
                }
            }
            true
        }
        ProxyEvent::Shutdown => false,
    }
}

fn handle_viewport_update(shared: &Rc<RefCell<SharedState>>, width: i32, height: i32, scale: f64) {
    let mut state = shared.borrow_mut();
    state.configure_toplevels(width.max(1), height.max(1));
    if let Ok(mut guard) = state.current_scale.lock() {
        *guard = scale;
    }
    let scale_120 = (scale * 120.0).round() as u32;
    state.update_fractional_scales(scale_120);
}

async fn run_listener(
    sid: u32,
    listener: tokio::net::UnixListener,
    state: Rc<State>,
    shared: Rc<RefCell<SharedState>>,
    event_rx: flume::Receiver<ProxyEvent>,
    viewport_rx: flume::Receiver<(i32, i32, f64)>,
) {
    // SAFETY: AsyncFd holds an Rc<OwnedFd> so the same descriptor stays open until deregistration.
    let registered = unsafe { tokio::io::unix::AsyncFd::register(Rc::clone(state.poll_fd())) };
    let poll_fd = match registered {
        Ok(fd) => fd,
        Err(_) => {
            record(Event::new("mpv.proxy_poll_failed", sid));
            return;
        }
    };

    let mut first_viewport = true;
    while state.is_not_destroyed() {
        if let Err(_) = state.dispatch_available() {
            record(Event::new("mpv.proxy_dispatch_failed", sid));
            return;
        }
        if let Err(_) = state.before_poll() {
            record(Event::new("mpv.proxy_poll_failed", sid));
            return;
        }

        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _addr)) => {
                    if let Ok(stream) = stream.into_std()
                        && let Ok(client) = state.add_client(&Rc::new(OwnedFd::from(stream)))
                    {
                        client.set_handler(ClientHandlerImpl);
                        client.display().set_handler(DisplayHandler {
                            state: Rc::clone(&shared),
                        });
                        record(Event::new("mpv.proxy_connected", sid));
                    } else {
                        record(Event::new("mpv.proxy_client_failed", sid));
                    }
                }
                Err(_) => {
                    record(Event::new("mpv.proxy_client_failed", sid));
                    return;
                }
            },
            result = poll_fd.readable() => match result {
                Ok(mut guard) => guard.clear_ready(),
                Err(_) => {
                    record(Event::new("mpv.proxy_poll_failed", sid));
                    return;
                }
            },
            event = event_rx.recv_async() => match event {
                Ok(event) => {
                    if !handle_proxy_event(&shared, event) {
                        return;
                    }
                }
                Err(_) => return,
            },
            viewport = viewport_rx.recv_async() => match viewport {
                Ok(mut viewport) => {
                    while let Ok(latest) = viewport_rx.try_recv() {
                        viewport = latest;
                    }
                    if first_viewport && viewport.0 > 0 && viewport.1 > 0 {
                        record(Event::new("mpv.proxy_viewport", sid));
                        first_viewport = false;
                    }
                    handle_viewport_update(&shared, viewport.0, viewport.1, viewport.2);
                }
                Err(_) => return,
            },
        }
    }
}

fn serve_listener(
    sid: u32,
    std_listener: std::os::unix::net::UnixListener,
    upstream: String,
    allowed_formats: Arc<HashSet<(u32, u64)>>,
    gate: Arc<crate::playback_gate::Gate>,
    frame_tx: flume::Sender<SurfaceUpdate>,
    viewport_rx: flume::Receiver<(i32, i32, f64)>,
    event_tx: flume::Sender<ProxyEvent>,
    event_rx: flume::Receiver<ProxyEvent>,
) {
    let state = match State::builder(Baseline::ALL_OF_THEM)
        .with_server_display_name(&upstream)
        .build()
    {
        Ok(s) => s,
        Err(_) => {
            record(Event::new("mpv.proxy_init_failed", sid));
            return;
        }
    };

    // Break client-handler cycles and close sockets on every listener exit.
    // Otherwise mpv's VO can stay blocked in a Wayland roundtrip on teardown.
    let _destroy = state.create_destructor();
    let shared = Rc::new(RefCell::new(SharedState {
        buffer_info: HashMap::new(),
        allowed_formats,
        gate,
        frame_tx,
        event_tx,
        frame_callbacks: HashMap::new(),
        next_callback_batch_id: 1,
        toplevels: Vec::new(),
        configure_serial: 1,
        viewport: None,
        fractional_scales: Vec::new(),
        surfaces: Vec::new(),
        current_scale: Mutex::new(1.0),
    }));

    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
    else {
        record(Event::new("mpv.proxy_init_failed", sid));
        return;
    };
    runtime.block_on(async move {
        let Ok(listener) = tokio::net::UnixListener::from_std(std_listener) else {
            record(Event::new("mpv.proxy_init_failed", sid));
            return;
        };
        record(Event::new("mpv.proxy_listening", sid));
        run_listener(sid, listener, state, shared, event_rx, viewport_rx).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mpv;
    use std::time::{Duration, Instant};

    #[test]
    fn wl_proxy_accepts_mpv_gpu_next_without_opening_external_window() {
        probe_shader_switches("opengl", false);
    }

    #[test]
    #[ignore = "requires a live Vulkan Wayland session, run with --test-threads=1"]
    fn paused_waylandvk_submits_artcnn_frames_without_clock_drift() {
        assert!(std::env::var_os("WAYLAND_DISPLAY").is_some());
        probe_shader_switches("vulkan", true);
    }

    struct TestStageTracker {
        start: Instant,
        deadline: Instant,
        last: Mutex<String>,
    }

    impl TestStageTracker {
        fn new(timeout: Duration) -> Self {
            let start = Instant::now();
            Self {
                start,
                deadline: start + timeout,
                last: Mutex::new("initializing".to_owned()),
            }
        }

        fn stage(&self, stage: impl Into<String>) {
            let stage = stage.into();
            eprintln!(
                "[wl-proxy-shader-test] +{:.3}s stage: {stage}",
                self.start.elapsed().as_secs_f64()
            );
            *self.last.lock().unwrap_or_else(|err| err.into_inner()) = stage;
        }

        fn last(&self) -> String {
            self.last
                .lock()
                .map(|guard| guard.clone())
                .unwrap_or_else(|err| err.into_inner().clone())
        }

        fn deadline(&self) -> Instant {
            self.deadline
        }

        fn check_deadline(&self) -> Result<(), String> {
            if Instant::now() >= self.deadline {
                Err(self.timeout_error())
            } else {
                Ok(())
            }
        }

        fn timeout_error(&self) -> String {
            format!(
                "Wayland shader regression timed out after {:.1}s at stage `{}`",
                self.deadline.duration_since(self.start).as_secs_f64(),
                self.last()
            )
        }
    }

    fn join_thread_before(
        handle: std::thread::JoinHandle<()>,
        deadline: Instant,
    ) -> Result<(), std::thread::JoinHandle<()>> {
        while !handle.is_finished() {
            if Instant::now() >= deadline {
                return Err(handle);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = handle.join();
        Ok(())
    }

    fn probe_shader_switches(api: &str, paused: bool) {
        if std::env::var("WAYLAND_DISPLAY").is_err() {
            return;
        }
        let tracker = TestStageTracker::new(if paused {
            Duration::from_secs(300)
        } else {
            Duration::from_secs(90)
        });
        tracker.stage("spawning wl-proxy");
        let mut allowed = HashSet::new();
        allowed.insert((0x34325241, 0)); // AR24 linear
        allowed.insert((0x34325258, 0)); // XR24 linear
        let mut proxy = WlProxySession::spawn(allowed).expect("spawn wl-proxy");

        tracker.stage("creating mpv handle");
        mpv::ensure_c_numeric_locale();
        let handle = unsafe { mpv::mpv_create() };
        assert!(!handle.is_null());

        let mut pending_switch: Option<std::thread::JoinHandle<()>> = None;
        let mut player_holder: Option<Arc<crate::playback::HandlePtr>> = None;
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
            || -> Result<(), String> {
                tracker.stage("arming wayland display");
                if !proxy.arm_wayland_display() {
                    return Err(format!(
                        "arm_wayland_display failed at stage `{}`",
                        tracker.last()
                    ));
                }
                let _ = proxy.viewport_tx.send((960, 540, 1.0));

                tracker.stage("configuring wayland mpv output");
                unsafe {
                    super::super::wayland::configure_wayland_output(handle);
                    mpv::set_option_str(handle, "gpu-api", api)
                        .map_err(|err| format!("set gpu-api failed: {err}"))?;
                    if paused {
                        mpv::set_option_str(handle, "pause", "yes")
                            .map_err(|err| format!("set pause failed: {err}"))?;
                    }
                    let _ = mpv::set_option_str(handle, "ao", "null");
                    let _ = mpv::set_option_str(handle, "idle", "yes");
                }
                tracker.stage("initializing mpv");
                let rc = unsafe { mpv::mpv_initialize(handle) };
                if rc < 0 {
                    return Err(format!(
                        "mpv_initialize failed at stage `{}`: {}",
                        tracker.last(),
                        mpv::error_message(rc)
                    ));
                }
                unsafe {
                    mpv::request_log_messages(handle, "error");
                }

                // A 16:10 SDR source should stay SDR through a fullscreen round trip.
                tracker.stage("loading synthetic SDR video");
                unsafe {
                    mpv::run_command(handle, &["loadfile", "av://lavfi:testsrc2=size=640x400"])
                        .map_err(|err| format!("load synthetic SDR video failed: {err}"))?;
                }
                tracker.stage("attaching player gate");
                let mut client = crate::playback::HandlePtr::new(handle);
                client.gate = proxy.gate.clone();
                let player = Arc::new(client);
                player_holder = Some(Arc::clone(&player));
                let tag = crate::playback::SessionTag::default();
                let sizes = [(960, 540), (1280, 720), (1024, 800), (960, 540)];
                for (index, (width, height)) in sizes.into_iter().enumerate() {
                    tracker.check_deadline()?;
                    // Keep servicing frame callbacks while the event worker switches presets.
                    let preset = match index {
                        1 => vec!["ArtCNN_C4F32.glsl".to_owned()],
                        2 => vec!["ArtCNN_C4F16.glsl".to_owned()],
                        _ => vec![],
                    };
                    tracker.stage(format!("round {index}: queue shader switch"));
                    player.queue_shaders(preset.clone());
                    let worker = player.clone();
                    let ticket = player.gate.begin(tag, true);
                    let (switch_tx, switch_rx) = flume::unbounded::<Result<String, String>>();
                    let switch = std::thread::Builder::new()
                        .name(format!("nexus-wl-shader-switch-{index}"))
                        .spawn(move || {
                            let result = match worker.apply_pending_shaders() {
                                Some(result) => result,
                                None => Err("pending shader list missing".to_owned()),
                            };
                            if result.is_ok() {
                                worker.redraw_after_switch(ticket);
                            }
                            let _ = switch_tx.send(result);
                        })
                        .map_err(|err| format!("spawn shader switch thread failed: {err}"))?;
                    pending_switch = Some(switch);
                    if index != 0 {
                        proxy
                            .viewport_tx
                            .send((width, height, 1.0))
                            .map_err(|err| format!("viewport send failed: {err}"))?;
                    }
                    tracker.stage(format!(
                        "round {index}: waiting for target frame {width}x{height}"
                    ));
                    let per_round_deadline = (Instant::now()
                        + Duration::from_secs(if paused { 300 } else { 30 }))
                    .min(tracker.deadline());
                    loop {
                        if Instant::now() >= tracker.deadline() {
                            return Err(tracker.timeout_error());
                        }
                        if Instant::now() >= per_round_deadline {
                            return Err(format!(
                                "round {index}: timed out waiting for target frame {width}x{height} (last stage `{}`)",
                                tracker.last()
                            ));
                        }
                        let update = match proxy
                            .frame_rx
                            .recv_deadline(per_round_deadline.min(tracker.deadline()))
                        {
                            Ok(update) => update,
                            Err(_) => {
                                if Instant::now() >= tracker.deadline() {
                                    return Err(tracker.timeout_error());
                                }
                                return Err(format!(
                                    "round {index}: timed out waiting for target frame {width}x{height} (last stage `{}`)",
                                    tracker.last()
                                ));
                            }
                        };
                        if let Some(cb) = update.frame_callbacks {
                            cb.done((gtk4::glib::monotonic_time() / 1000) as u32);
                        }
                        if let SurfaceContentUpdate::Frame(frame) = update.content {
                            if frame.rec2100_pq {
                                return Err(format!(
                                    "round {index}: SDR was promoted to PQ at stage `{}`",
                                    tracker.last()
                                ));
                            }
                            if update.ticket == ticket
                                && (frame.width as i32, frame.height as i32) == (width, height)
                            {
                                break;
                            }
                        }
                    }
                    tracker.stage(format!(
                        "round {index}: received target frame; joining shader switch thread"
                    ));
                    let switch_handle = pending_switch.take().expect("shader switch thread");
                    let applied = match switch_rx.recv_deadline(tracker.deadline()) {
                        Ok(Ok(applied)) => {
                            match join_thread_before(switch_handle, tracker.deadline()) {
                                Ok(()) => applied,
                                Err(handle) => {
                                    pending_switch = Some(handle);
                                    return Err(format!(
                                        "round {index}: shader switch thread did not exit in time (last stage `{}`)",
                                        tracker.last()
                                    ));
                                }
                            }
                        }
                        Ok(Err(err)) => {
                            if let Err(handle) = join_thread_before(
                                switch_handle,
                                Instant::now() + Duration::from_secs(1),
                            ) {
                                pending_switch = Some(handle);
                            }
                            return Err(format!("round {index}: shader switch failed: {err}"));
                        }
                        Err(err) => {
                            if Instant::now() >= tracker.deadline() {
                                pending_switch = Some(switch_handle);
                                return Err(tracker.timeout_error());
                            }
                            match join_thread_before(
                                switch_handle,
                                Instant::now() + Duration::from_secs(1),
                            ) {
                                Ok(()) => {
                                    return Err(format!(
                                        "round {index}: shader switch thread exited without result ({err})"
                                    ));
                                }
                                Err(handle) => {
                                    pending_switch = Some(handle);
                                    return Err(format!(
                                        "round {index}: shader switch thread did not report result ({err})"
                                    ));
                                }
                            }
                        }
                    };
                    tracker.stage(format!("round {index}: verifying round results"));
                    if paused {
                        let pos = unsafe { mpv::get_property_str(handle, "time-pos") }.ok_or_else(
                            || {
                                format!(
                                    "round {index}: time-pos unavailable at stage `{}`",
                                    tracker.last()
                                )
                            },
                        )?;
                        let pos = pos.parse::<f64>().map_err(|err| {
                            format!(
                                "round {index}: invalid time-pos `{pos}`: {err} (last stage `{}`)",
                                tracker.last()
                            )
                        })?;
                        if pos >= 0.1 {
                            return Err(format!(
                                "round {index}: clock advanced to {pos} (last stage `{}`)",
                                tracker.last()
                            ));
                        }
                    }
                    if applied.is_empty() != preset.is_empty()
                        || !preset.iter().all(|name| applied.contains(name))
                    {
                        return Err(format!(
                            "round {index}: expected shaders {preset:?}, got {applied:?} (last stage `{}`)",
                            tracker.last()
                        ));
                    }
                    let osd = unsafe { mpv::get_property_str(handle, "osd-dimensions") }
                        .ok_or_else(|| {
                            format!(
                                "round {index}: osd-dimensions unavailable at stage `{}`",
                                tracker.last()
                            )
                        })?;
                    let dims: serde_json::Value = serde_json::from_str(&osd).map_err(|err| {
                        format!("round {index}: invalid osd-dimensions `{osd}`: {err}")
                    })?;
                    let margin = |key: &str| {
                        dims[key].as_i64().ok_or_else(|| {
                            format!("round {index}: osd-dimensions missing `{key}`: {osd}")
                        })
                    };
                    let video_w = width - margin("ml")? as i32 - margin("mr")? as i32;
                    let video_h = height - margin("mt")? as i32 - margin("mb")? as i32;
                    if (video_w * 10 - video_h * 16).abs() > 16 {
                        return Err(format!(
                            "round {index}: aspect mismatch at stage `{}`: {osd}",
                            tracker.last()
                        ));
                    }
                }

                tracker.stage("draining mpv backend errors");
                let mut backend_errors = Vec::new();
                loop {
                    let ev = unsafe { &*mpv::mpv_wait_event(handle, 0.0) };
                    if ev.event_id == mpv::MPV_EVENT_NONE {
                        break;
                    }
                    if ev.event_id == mpv::MPV_EVENT_LOG_MESSAGE && !ev.data.is_null() {
                        let msg = unsafe { &*(ev.data as *const mpv::mpv_event_log_message) };
                        let prefix = if msg.prefix.is_null() {
                            ""
                        } else {
                            unsafe { std::ffi::CStr::from_ptr(msg.prefix) }
                                .to_str()
                                .unwrap_or("")
                        };
                        let text = if msg.text.is_null() {
                            ""
                        } else {
                            unsafe { std::ffi::CStr::from_ptr(msg.text) }
                                .to_str()
                                .unwrap_or("")
                                .trim()
                        };
                        if prefix.contains("libplacebo")
                            || text.contains("Failed executing hook")
                            || text.contains("shaderc compile status 'error'")
                        {
                            backend_errors.push(format!("[{prefix}] {text}"));
                        }
                    }
                }
                if !backend_errors.is_empty() {
                    return Err(format!(
                        "unexpected mpv shader/libplacebo errors:\n{}",
                        backend_errors.join("\n")
                    ));
                }
                Ok(())
            },
        ));

        let failure = match outcome {
            Ok(Ok(())) => None,
            Ok(Err(err)) => Some(err),
            Err(payload) => {
                let message = payload
                    .downcast_ref::<&str>()
                    .map(|s| (*s).to_owned())
                    .or_else(|| payload.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "unknown panic".to_owned());
                Some(format!("panic at stage `{}`: {message}", tracker.last()))
            }
        };

        let mut residual_threads = Vec::new();
        tracker.stage("cleanup: shutting down wl-proxy");
        proxy.shutdown();
        if !proxy.join_listener(Duration::from_secs(2)) {
            residual_threads.push("wl-proxy listener thread".to_owned());
        }
        if let Some(handle) = pending_switch.take() {
            tracker.stage("cleanup: joining shader switch thread");
            match join_thread_before(handle, Instant::now() + Duration::from_secs(5)) {
                Ok(()) => {}
                Err(handle) => {
                    pending_switch = Some(handle);
                    residual_threads.push("shader switch thread".to_owned());
                }
            }
        }
        drop(player_holder.take());
        if pending_switch.is_some() {
            residual_threads.push(
                "mpv handle kept alive because shader switch thread was still running".to_owned(),
            );
        } else {
            tracker.stage("cleanup: terminating mpv");
            let (done_tx, done_rx) = flume::bounded::<()>(1);
            let handle_addr = handle as usize;
            match std::thread::Builder::new()
                .name("nexus-wl-shader-test-cleanup".to_owned())
                .spawn(move || {
                    let handle = handle_addr as *mut crate::mpv::mpv_handle;
                    unsafe {
                        mpv::mpv_wakeup(handle);
                        mpv::mpv_terminate_destroy(handle);
                    }
                    let _ = done_tx.send(());
                }) {
                Ok(join) => {
                    if done_rx
                        .recv_deadline(Instant::now() + Duration::from_secs(5))
                        .is_err()
                    {
                        residual_threads.push("mpv teardown thread".to_owned());
                        drop(join);
                    } else {
                        let _ = join.join();
                    }
                }
                Err(err) => {
                    residual_threads.push(format!("mpv teardown thread failed to spawn: {err}"))
                }
            }
        }

        if let Some(failure) = failure {
            panic!(
                "{failure}; last stage `{}`; residual threads: {:?}",
                tracker.last(),
                residual_threads
            );
        }
        assert!(
            residual_threads.is_empty(),
            "Wayland shader regression left residual threads after stage `{}`: {:?}",
            tracker.last(),
            residual_threads
        );
    }
}
