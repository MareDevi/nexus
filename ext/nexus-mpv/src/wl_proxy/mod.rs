//! Per-instance Wayland protocol proxy for embedding `mpv` (`vo=gpu-next`) inside GTK 4
//! via `zwp_linux_dmabuf_v1` -> `gdk::DmabufTextureBuilder` -> `gtk::GraphicsOffload`.

#![cfg(target_os = "linux")]

mod dmabuf;
mod drm;
mod surface;
mod xdg;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::os::fd::{IntoRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::thread;

use wl_proxy::baseline::Baseline;
use wl_proxy::client::ClientHandler;
use wl_proxy::global_mapper::GlobalMapper;
use wl_proxy::object::{Object, ObjectCoreApi, ObjectRcUtils};
use wl_proxy::protocols::ObjectInterface;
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
use wl_proxy::state::{Destructor, State};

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
    buffer_id: u64,
    event_tx: flume::Sender<ProxyEvent>,
}

impl Drop for DmabufFrame {
    fn drop(&mut self) {
        let _ = self.event_tx.send(ProxyEvent::ReleaseBuffer(self.buffer_id));
    }
}

pub enum SurfaceContentUpdate {
    Unchanged,
    Frame(DmabufFrame),
    Clear,
}

pub struct SurfaceUpdate {
    pub content: SurfaceContentUpdate,
    pub frame_callbacks: Option<FrameCallbacks>,
}

/// Handle to a live per-player `wl-proxy` session.
pub struct WlProxySession {
    pub frame_rx: flume::Receiver<SurfaceUpdate>,
    pub viewport_tx: flume::Sender<(i32, i32, f64)>,
    event_tx: flume::Sender<ProxyEvent>,
    client_fd: Option<OwnedFd>,
}

impl WlProxySession {
    /// Spawns a new `wl-proxy` thread connected to the current `WAYLAND_DISPLAY`.
    pub fn spawn(allowed_formats: HashSet<(u32, u64)>) -> Option<Self> {
        let upstream = std::env::var("WAYLAND_DISPLAY").ok()?;
        if upstream.trim().is_empty() {
            return None;
        }
        let (client, server) = UnixStream::pair().ok()?;
        let (frame_tx, frame_rx) = flume::unbounded::<SurfaceUpdate>();
        let (viewport_tx, viewport_rx) = flume::unbounded::<(i32, i32, f64)>();
        let (event_tx, event_rx) = flume::unbounded::<ProxyEvent>();
        let worker_event_tx = event_tx.clone();
        let allowed = Arc::new(allowed_formats);

        thread::Builder::new()
            .name("nexus-wl-proxy".to_owned())
            .spawn(move || {
                serve_client(
                    server.into(),
                    upstream,
                    allowed,
                    frame_tx,
                    viewport_rx,
                    worker_event_tx,
                    event_rx,
                );
            })
            .ok()?;

        Some(Self {
            frame_rx,
            viewport_tx,
            event_tx,
            client_fd: Some(client.into()),
        })
    }

    /// Arms `WAYLAND_SOCKET` for the upcoming `mpv` Wayland connection.
    /// `libwayland-client` consumes and closes the fd when `mpv` connects.
    pub fn arm_wayland_socket(&mut self) -> bool {
        let Some(fd) = self.client_fd.take() else {
            return false;
        };
        let raw_fd = fd.into_raw_fd();
        // SAFETY: `WAYLAND_SOCKET` is set on the GTK main thread right before mpv initializes
        // its Wayland connection, matching libwayland-client's documented contract.
        unsafe {
            std::env::set_var("WAYLAND_SOCKET", raw_fd.to_string());
        }
        true
    }

    pub fn shutdown(&self) {
        let _ = self.event_tx.send(ProxyEvent::Shutdown);
    }
}

impl Drop for WlProxySession {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub(crate) struct SharedState {
    pub buffer_info: HashMap<u64, BufferInfo>,
    pub allowed_formats: Arc<HashSet<(u32, u64)>>,
    pub frame_tx: flume::Sender<SurfaceUpdate>,
    pub event_tx: flume::Sender<ProxyEvent>,
    pub frame_callbacks: HashMap<u64, Vec<Rc<WlCallback>>>,
    pub next_callback_batch_id: u64,
    pub toplevels: Vec<ToplevelEntry>,
    pub configure_serial: u32,
    pub fractional_scales: Vec<Rc<WpFractionalScaleV1>>,
    pub surfaces: Vec<Rc<WlSurface>>,
    pub current_scale: Mutex<f64>,
}

impl SharedState {
    fn configure_toplevels(&mut self, width: i32, height: i32) {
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

            if let Some(compositor) = compositor {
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

struct ClientHandlerImpl {
    _destructor: Destructor,
}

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

async fn run_client(
    state: Rc<State>,
    shared: Rc<RefCell<SharedState>>,
    event_rx: flume::Receiver<ProxyEvent>,
    viewport_rx: flume::Receiver<(i32, i32, f64)>,
) {
    let Ok(poll_fd) = tokio::io::unix::AsyncFd::new(Rc::clone(state.poll_fd())) else {
        return;
    };

    while state.is_not_destroyed() {
        if state.dispatch_available().is_err() || state.before_poll().is_err() {
            return;
        }

        tokio::select! {
            result = poll_fd.readable() => match result {
                Ok(mut guard) => guard.clear_ready(),
                Err(_) => return,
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
                    handle_viewport_update(&shared, viewport.0, viewport.1, viewport.2);
                }
                Err(_) => return,
            },
        }
    }
}

fn serve_client(
    socket: OwnedFd,
    upstream: String,
    allowed_formats: Arc<HashSet<(u32, u64)>>,
    frame_tx: flume::Sender<SurfaceUpdate>,
    viewport_rx: flume::Receiver<(i32, i32, f64)>,
    event_tx: flume::Sender<ProxyEvent>,
    event_rx: flume::Receiver<ProxyEvent>,
) {
    let Ok(state) = State::builder(Baseline::ALL_OF_THEM)
        .with_server_display_name(&upstream)
        .build()
    else {
        return;
    };
    let Ok(client) = state.add_client(&Rc::new(socket)) else {
        return;
    };
    client.set_handler(ClientHandlerImpl {
        _destructor: state.create_destructor(),
    });

    let shared = Rc::new(RefCell::new(SharedState {
        buffer_info: HashMap::new(),
        allowed_formats,
        frame_tx,
        event_tx,
        frame_callbacks: HashMap::new(),
        next_callback_batch_id: 1,
        toplevels: Vec::new(),
        configure_serial: 1,
        fractional_scales: Vec::new(),
        surfaces: Vec::new(),
        current_scale: Mutex::new(1.0),
    }));
    client.display().set_handler(DisplayHandler {
        state: Rc::clone(&shared),
    });

    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_io()
        .build()
    else {
        return;
    };
    runtime.block_on(run_client(state, shared, event_rx, viewport_rx));
}
