#![cfg(target_os = "linux")]

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use wl_proxy::object::ObjectCoreApi;
use wl_proxy::protocols::fractional_scale_v1::wp_fractional_scale_manager_v1::{
    WpFractionalScaleManagerV1, WpFractionalScaleManagerV1Handler,
};
use wl_proxy::protocols::fractional_scale_v1::wp_fractional_scale_v1::{
    WpFractionalScaleV1, WpFractionalScaleV1Handler,
};
use wl_proxy::protocols::viewporter::wp_viewport::{WpViewport, WpViewportHandler};
use wl_proxy::protocols::viewporter::wp_viewporter::{WpViewporter, WpViewporterHandler};
use wl_proxy::protocols::wayland::wl_buffer::WlBuffer;
use wl_proxy::protocols::wayland::wl_callback::WlCallback;
use wl_proxy::protocols::wayland::wl_compositor::{WlCompositor, WlCompositorHandler};
use wl_proxy::protocols::wayland::wl_subcompositor::{WlSubcompositor, WlSubcompositorHandler};
use wl_proxy::protocols::wayland::wl_subsurface::{WlSubsurface, WlSubsurfaceHandler};
use wl_proxy::protocols::wayland::wl_surface::{WlSurface, WlSurfaceHandler};

use super::{FrameCallbacks, SharedState, SurfaceContentUpdate, SurfaceUpdate};

pub(crate) struct CompositorHandler {
    pub state: Rc<RefCell<SharedState>>,
}

impl WlCompositorHandler for CompositorHandler {
    fn handle_create_surface(&mut self, slf: &Rc<WlCompositor>, id: &Rc<WlSurface>) {
        // Color feedback needs a real surface. Keep it roleless and unmapped:
        // GTK owns presentation, so only create and destroy reach the compositor.
        slf.send_create_surface(id);
        id.set_forward_to_server(false);
        id.set_handler(SurfaceHandler {
            shared: Rc::clone(&self.state),
            pending_buffer: None,
            rec2100_pq: Rc::default(),
            pending_callbacks: Vec::new(),
        });

        let mut state = self.state.borrow_mut();
        if id.version() >= 6 {
            let scale = state.current_scale.lock().map(|g| *g).unwrap_or(1.0);
            id.send_preferred_buffer_scale(scale.ceil() as i32);
        }
        state.surfaces.push(Rc::clone(id));
    }
}

pub(crate) struct SubcompositorHandler;

impl WlSubcompositorHandler for SubcompositorHandler {
    fn handle_get_subsurface(
        &mut self,
        _slf: &Rc<WlSubcompositor>,
        id: &Rc<WlSubsurface>,
        _surface: &Rc<WlSurface>,
        _parent: &Rc<WlSurface>,
    ) {
        id.set_forward_to_server(false);
        id.set_handler(SubsurfaceHandler);
    }
}

struct SubsurfaceHandler;

impl WlSubsurfaceHandler for SubsurfaceHandler {
    fn handle_destroy(&mut self, slf: &Rc<WlSubsurface>) {
        slf.delete_id();
    }
}

pub(crate) struct ViewporterHandler;

impl WpViewporterHandler for ViewporterHandler {
    fn handle_destroy(&mut self, slf: &Rc<WpViewporter>) {
        slf.delete_id();
    }

    fn handle_get_viewport(
        &mut self,
        _slf: &Rc<WpViewporter>,
        id: &Rc<WpViewport>,
        _surface: &Rc<WlSurface>,
    ) {
        id.set_forward_to_server(false);
        id.set_handler(ViewportHandler);
    }
}

struct ViewportHandler;

impl WpViewportHandler for ViewportHandler {
    fn handle_destroy(&mut self, slf: &Rc<WpViewport>) {
        slf.delete_id();
    }
}

pub(crate) struct FractionalScaleManagerHandler {
    pub state: Rc<RefCell<SharedState>>,
}

impl WpFractionalScaleManagerV1Handler for FractionalScaleManagerHandler {
    fn handle_destroy(&mut self, slf: &Rc<WpFractionalScaleManagerV1>) {
        slf.delete_id();
    }

    fn handle_get_fractional_scale(
        &mut self,
        _slf: &Rc<WpFractionalScaleManagerV1>,
        id: &Rc<WpFractionalScaleV1>,
        _surface: &Rc<WlSurface>,
    ) {
        id.set_forward_to_server(false);
        let scale = self
            .state
            .borrow()
            .current_scale
            .lock()
            .map(|g| *g)
            .unwrap_or(1.0);
        let scale_120 = (scale * 120.0).round() as u32;
        id.send_preferred_scale(scale_120);
        id.set_handler(FractionalScaleHandler {
            state: Rc::clone(&self.state),
        });
        self.state
            .borrow_mut()
            .fractional_scales
            .push(Rc::clone(id));
    }
}

struct FractionalScaleHandler {
    state: Rc<RefCell<SharedState>>,
}

impl WpFractionalScaleV1Handler for FractionalScaleHandler {
    fn handle_destroy(&mut self, slf: &Rc<WpFractionalScaleV1>) {
        self.state
            .borrow_mut()
            .fractional_scales
            .retain(|s| !Rc::ptr_eq(s, slf));
        slf.delete_id();
    }
}

pub(super) struct SurfaceHandler {
    pub rec2100_pq: Rc<Cell<bool>>,
    shared: Rc<RefCell<SharedState>>,
    pending_buffer: Option<Option<Rc<WlBuffer>>>,
    pending_callbacks: Vec<Rc<WlCallback>>,
}

impl WlSurfaceHandler for SurfaceHandler {
    fn handle_destroy(&mut self, slf: &Rc<WlSurface>) {
        let surface_id = slf.unique_id();
        self.shared
            .borrow_mut()
            .surfaces
            .retain(|surface| surface.unique_id() != surface_id);
        slf.send_destroy();
    }

    fn handle_attach(
        &mut self,
        _slf: &Rc<WlSurface>,
        buffer: Option<&Rc<WlBuffer>>,
        _x: i32,
        _y: i32,
    ) {
        self.pending_buffer = Some(buffer.map(Rc::clone));
    }

    fn handle_frame(&mut self, _slf: &Rc<WlSurface>, callback: &Rc<WlCallback>) {
        self.pending_callbacks.push(Rc::clone(callback));
    }

    fn handle_commit(&mut self, _slf: &Rc<WlSurface>) {
        let mut state = self.shared.borrow_mut();
        let callbacks = std::mem::take(&mut self.pending_callbacks);
        let frame_callbacks = if callbacks.is_empty() {
            None
        } else {
            let callback_batch_id = state.next_callback_batch_id;
            state.next_callback_batch_id = callback_batch_id.wrapping_add(1);
            state.frame_callbacks.insert(callback_batch_id, callbacks);

            Some(FrameCallbacks {
                callback_batch_id,
                event_tx: state.event_tx.clone(),
            })
        };

        let content = match self.pending_buffer.take() {
            None => SurfaceContentUpdate::Unchanged,
            Some(None) => SurfaceContentUpdate::Clear,
            Some(Some(buffer)) => {
                if let Some(info) = state.buffer_info.get(&buffer.unique_id()) {
                    match info.to_frame(
                        buffer.unique_id(),
                        self.rec2100_pq.get(),
                        state.event_tx.clone(),
                    ) {
                        Some(frame) => SurfaceContentUpdate::Frame(frame),
                        None => {
                            buffer.send_release();
                            SurfaceContentUpdate::Clear
                        }
                    }
                } else {
                    buffer.send_release();
                    SurfaceContentUpdate::Clear
                }
            }
        };
        let ticket = state.gate.ticket();
        let frame_tx = state.frame_tx.clone();
        drop(state);

        if !matches!(content, SurfaceContentUpdate::Unchanged) || frame_callbacks.is_some() {
            let _ = frame_tx.send(SurfaceUpdate {
                ticket,
                content,
                frame_callbacks,
            });
        }
    }
}
