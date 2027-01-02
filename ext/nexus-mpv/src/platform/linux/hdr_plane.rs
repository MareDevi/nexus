//! A PQ video underlay for Wayland. GTK still composites the controls in SDR.
//! Use GTK's connection because a subsurface and its parent must share a client.
use std::collections::{HashMap, HashSet};
use std::os::fd::AsFd;

use glib::translate::ToGlibPtr;
use gtk4::{self as gtk, gdk, glib, prelude::*};
use wayland_client::{
    Connection, Dispatch, EventQueue, Proxy, QueueHandle, WEnum,
    backend::{Backend, ObjectId},
    delegate_noop,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{
        wl_buffer::{self, WlBuffer},
        wl_compositor::WlCompositor,
        wl_region::WlRegion,
        wl_registry::WlRegistry,
        wl_subcompositor::WlSubcompositor,
        wl_subsurface::WlSubsurface,
        wl_surface::WlSurface,
    },
};
use wayland_protocols::wp::{
    color_management::v1::client::{
        wp_color_management_surface_feedback_v1::{
            self as feedback, WpColorManagementSurfaceFeedbackV1,
        },
        wp_color_management_surface_v1::WpColorManagementSurfaceV1,
        wp_color_manager_v1::{self as color, WpColorManagerV1},
        wp_image_description_creator_params_v1::WpImageDescriptionCreatorParamsV1,
        wp_image_description_info_v1::{self as info, WpImageDescriptionInfoV1},
        wp_image_description_v1::{self as description, WpImageDescriptionV1},
    },
    linux_dmabuf::zv1::client::{
        zwp_linux_buffer_params_v1::{Flags, ZwpLinuxBufferParamsV1},
        zwp_linux_dmabuf_v1::{self as dmabuf, ZwpLinuxDmabufV1},
    },
    viewporter::client::{wp_viewport::WpViewport, wp_viewporter::WpViewporter},
};

use super::output::{CompositorColorFeedback, evaluate_compositor_feedback};
use super::wl_proxy::DmabufFrame;

// These GDK Wayland accessors are part of libgtk-4, outside gdk4's cross-platform API.
unsafe extern "C" {
    fn gdk_wayland_display_get_wl_display(display: *mut gdk::ffi::GdkDisplay) -> *mut libc::c_void;
    fn gdk_wayland_surface_get_wl_surface(surface: *mut gdk::ffi::GdkSurface) -> *mut libc::c_void;
}

#[derive(Clone, Copy)]
enum ImageDescRole {
    Surface,
    Preferred,
}

#[derive(Default)]
struct PendingImageInfo {
    is_hdr_tf: bool,
    reference_lum: Option<u32>,
    target_max_lum: Option<u32>,
}

#[derive(Default)]
struct State {
    parametric: bool,
    perceptual: bool,
    bt2020: bool,
    pq: bool,
    ready: bool,
    needs_flush: bool,
    pending_info: PendingImageInfo,
    feedback: CompositorColorFeedback,
    formats: HashSet<(u32, u64)>,
    // Keep mpv's planes alive until the compositor has finished sampling them.
    buffers: HashMap<ObjectId, (WlBuffer, DmabufFrame)>,
}

delegate_noop!(State: ignore WlCompositor);
delegate_noop!(State: ignore WlSurface);
delegate_noop!(State: WlSubcompositor);
delegate_noop!(State: WlSubsurface);
delegate_noop!(State: WlRegion);
delegate_noop!(State: WpViewporter);
delegate_noop!(State: WpViewport);
// create_immed may disconnect the whole GTK client for an unsupported
// format/modifier pair. Only import combinations advertised on this connection.
impl Dispatch<ZwpLinuxDmabufV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &ZwpLinuxDmabufV1,
        event: dmabuf::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let dmabuf::Event::Modifier {
            format,
            modifier_hi,
            modifier_lo,
        } = event
        {
            state.formats.insert((
                format,
                u64::from(modifier_hi) << 32 | u64::from(modifier_lo),
            ));
        }
    }
}

delegate_noop!(State: ignore ZwpLinuxBufferParamsV1);
delegate_noop!(State: WpColorManagementSurfaceV1);
delegate_noop!(State: WpImageDescriptionCreatorParamsV1);

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &WlRegistry,
        _: wayland_client::protocol::wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<WpColorManagerV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &WpColorManagerV1,
        event: color::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            color::Event::SupportedFeature {
                feature: WEnum::Value(color::Feature::Parametric),
            } => state.parametric = true,
            color::Event::SupportedIntent {
                render_intent: WEnum::Value(color::RenderIntent::Perceptual),
            } => state.perceptual = true,
            color::Event::SupportedPrimariesNamed {
                primaries: WEnum::Value(color::Primaries::Bt2020),
            } => state.bt2020 = true,
            color::Event::SupportedTfNamed {
                tf: WEnum::Value(color::TransferFunction::St2084Pq),
            } => state.pq = true,
            _ => {}
        }
    }
}

impl Dispatch<WpImageDescriptionV1, ImageDescRole> for State {
    fn event(
        state: &mut Self,
        proxy: &WpImageDescriptionV1,
        event: description::Event,
        role: &ImageDescRole,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match role {
            ImageDescRole::Surface => {
                state.ready = matches!(
                    event,
                    description::Event::Ready { .. } | description::Event::Ready2 { .. }
                );
            }
            ImageDescRole::Preferred => match event {
                description::Event::Ready { .. } | description::Event::Ready2 { .. } => {
                    state.pending_info = PendingImageInfo::default();
                    let _ = proxy.get_information(qh, ());
                    proxy.destroy();
                    state.needs_flush = true;
                }
                description::Event::Failed { .. } => {
                    proxy.destroy();
                }
                _ => {}
            },
        }
    }
}

impl Dispatch<WpColorManagementSurfaceFeedbackV1, ()> for State {
    fn event(
        state: &mut Self,
        proxy: &WpColorManagementSurfaceFeedbackV1,
        event: feedback::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if matches!(
            event,
            feedback::Event::PreferredChanged { .. } | feedback::Event::PreferredChanged2 { .. }
        ) {
            let _ = proxy.get_preferred(qh, ImageDescRole::Preferred);
            state.needs_flush = true;
        }
    }
}

impl Dispatch<WpImageDescriptionInfoV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &WpImageDescriptionInfoV1,
        event: info::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            info::Event::TfNamed {
                tf: WEnum::Value(tf),
            } => {
                state.pending_info.is_hdr_tf = matches!(
                    tf,
                    color::TransferFunction::St2084Pq | color::TransferFunction::ExtLinear
                );
            }
            info::Event::Luminances { reference_lum, .. } => {
                state.pending_info.reference_lum = Some(reference_lum);
            }
            info::Event::TargetLuminance { max_lum, .. } => {
                state.pending_info.target_max_lum = Some(max_lum);
            }
            info::Event::Done => {
                state.feedback = evaluate_compositor_feedback(
                    state.pending_info.is_hdr_tf,
                    state.pending_info.reference_lum,
                    state.pending_info.target_max_lum,
                );
            }
            _ => {}
        }
    }
}

impl Dispatch<WlBuffer, ()> for State {
    fn event(
        state: &mut Self,
        buffer: &WlBuffer,
        event: wl_buffer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if matches!(event, wl_buffer::Event::Release) {
            state.buffers.remove(&buffer.id());
            buffer.destroy();
        }
    }
}

pub(super) struct HdrPlane {
    window: glib::WeakRef<gtk::Window>,
    display: gdk::Display,
    css: gtk::CssProvider,
    bounds: Option<(i32, i32, i32, i32)>,
    conn: Connection,
    surface: WlSurface,
    child: WlSubsurface,
    viewport: WpViewport,
    color_surface: WpColorManagementSurfaceV1,
    surface_feedback: WpColorManagementSurfaceFeedbackV1,
    dmabuf: ZwpLinuxDmabufV1,
    queue: EventQueue<State>,
    state: State,
}

impl HdrPlane {
    pub fn new(widget: &gtk::Widget, frame: &DmabufFrame) -> Option<Self> {
        let native = widget.native()?;
        let window = native.clone().dynamic_cast::<gtk::Window>().ok()?;
        let parent = native.surface()?;
        let display = parent.display();
        if display.type_().name() != "GdkWaylandDisplay" {
            return None;
        }

        // SAFETY: the native is realized, belongs to this Wayland display and
        // the borrowed parent is used only during setup. GTK owns the display
        // and dispatches its own queue. Never destroy GTK’s proxies.
        let (conn, parent) = unsafe {
            let display_ptr = gdk_wayland_display_get_wl_display(display.to_glib_none().0);
            let surface_ptr = gdk_wayland_surface_get_wl_surface(parent.to_glib_none().0);
            if display_ptr.is_null() || surface_ptr.is_null() {
                return None;
            }
            let conn = Connection::from_backend(Backend::from_foreign_display(display_ptr.cast()));
            let id = ObjectId::from_ptr(WlSurface::interface(), surface_ptr.cast()).ok()?;
            let parent = WlSurface::from_id(&conn, id).ok()?;
            (conn, parent)
        };
        let (globals, mut queue) = registry_queue_init::<State>(&conn).ok()?;
        let qh = queue.handle();
        let manager: WpColorManagerV1 = globals.bind(&qh, 1..=2, ()).ok()?;
        let compositor: WlCompositor = globals.bind(&qh, 4..=4, ()).ok()?;
        let sub: WlSubcompositor = globals.bind(&qh, 1..=1, ()).ok()?;
        let viewporter: WpViewporter = globals.bind(&qh, 1..=1, ()).ok()?;
        let dmabuf: ZwpLinuxDmabufV1 = globals.bind(&qh, 3..=3, ()).ok()?;

        globals.destroy();
        let mut state = State::default();
        queue.roundtrip(&mut state).ok()?;
        if !(state.parametric && state.perceptual && state.bt2020 && state.pq)
            || !state.formats.contains(&(frame.format, frame.modifier))
        {
            manager.destroy();
            return None;
        }
        let creator = manager.create_parametric_creator(&qh, ());
        creator.set_primaries_named(color::Primaries::Bt2020);
        creator.set_tf_named(color::TransferFunction::St2084Pq);
        let image = creator.create(&qh, ImageDescRole::Surface);
        queue.roundtrip(&mut state).ok()?;
        if !state.ready {
            image.destroy();
            manager.destroy();
            return None;
        }
        let surface = compositor.create_surface(&qh, ());
        let child = sub.get_subsurface(&surface, &parent, &qh, ());
        child.place_below(&parent);
        child.set_desync();
        let empty = compositor.create_region(&qh, ());
        surface.set_input_region(Some(&empty));
        empty.destroy();
        let viewport = viewporter.get_viewport(&surface, &qh, ());
        let color_surface = manager.get_surface(&surface, &qh, ());
        color_surface.set_image_description(&image, color::RenderIntent::Perceptual);
        let surface_feedback = manager.get_surface_feedback(&surface, &qh, ());
        let _ = surface_feedback.get_preferred(&qh, ImageDescRole::Preferred);
        image.destroy();
        manager.destroy();
        viewporter.destroy();
        sub.destroy();
        // Two roundtrips resolve get_preferred -> Ready -> get_information -> Done.
        let _ = queue.roundtrip(&mut state);
        let _ = queue.roundtrip(&mut state);
        state.needs_flush = false;
        // NSH's transparent class alone loses to user themes that paint
        // .background. Scope the override to this window for the plane's lifetime.
        let css = gtk::CssProvider::new();
        css.load_from_string(
            "window.nexus-hdr, window.nexus-hdr .nsh-dark, window.nexus-hdr .nsh-light {
                background: none;
            }",
        );
        gtk::style_context_add_provider_for_display(
            &display,
            &css,
            gtk::STYLE_PROVIDER_PRIORITY_USER + 1,
        );
        window.add_css_class("nexus-hdr");
        Some(Self {
            window: window.downgrade(),
            display,
            css,
            bounds: None,
            conn,
            surface,
            child,
            viewport,
            color_surface,
            surface_feedback,
            dmabuf,
            queue,
            state,
        })
    }

    // The proxy configures mpv for the entire video widget, including any
    // letterboxing. Reapply the destination on GTK layout even while paused.
    pub fn resize(&mut self, widget: &gtk::Widget) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let Some(origin) = widget.compute_point(&window, &gtk::graphene::Point::zero()) else {
            return;
        };
        let (dx, dy) = window.surface_transform();
        let x = (f64::from(origin.x()) - dx).round() as i32;
        let y = (f64::from(origin.y()) - dy).round() as i32;
        let width = widget.width().max(1);
        let height = widget.height().max(1);
        let bounds = (x, y, width, height);
        if self.bounds.replace(bounds) != Some(bounds) {
            self.child.set_position(x, y);
            self.viewport.set_destination(width, height);
            self.surface.commit();
        }
    }

    pub fn poll_feedback(&mut self) -> CompositorColorFeedback {
        let _ = self.queue.dispatch_pending(&mut self.state);
        if self.state.needs_flush {
            self.state.needs_flush = false;
            let _ = self.conn.flush();
        }
        self.state.feedback
    }

    pub fn supports(&self, frame: &DmabufFrame) -> bool {
        self.state.formats.contains(&(frame.format, frame.modifier))
    }

    pub fn present(&mut self, frame: DmabufFrame) {
        let _ = self.queue.dispatch_pending(&mut self.state);
        let qh = self.queue.handle();
        let params = self.dmabuf.create_params(&qh, ());
        for (index, plane) in frame.planes.iter().enumerate() {
            params.add(
                plane.fd.as_fd(),
                index as u32,
                plane.offset,
                plane.stride,
                (frame.modifier >> 32) as u32,
                frame.modifier as u32,
            );
        }
        let buffer = params.create_immed(
            frame.width as i32,
            frame.height as i32,
            frame.format,
            Flags::empty(),
            &qh,
            (),
        );
        params.destroy();
        self.surface.attach(Some(&buffer), 0, 0);
        self.surface.damage_buffer(0, 0, i32::MAX, i32::MAX);
        self.surface.commit();
        self.state.buffers.insert(buffer.id(), (buffer, frame));
        if self.state.needs_flush {
            self.state.needs_flush = false;
            let _ = self.conn.flush();
        }
    }
}

impl Drop for HdrPlane {
    fn drop(&mut self) {
        if let Some(window) = self.window.upgrade() {
            window.remove_css_class("nexus-hdr");
        }
        gtk::style_context_remove_provider_for_display(&self.display, &self.css);
        self.surface_feedback.destroy();
        self.color_surface.destroy();
        self.viewport.destroy();
        self.child.destroy();
        self.surface.destroy();
        self.dmabuf.destroy();
        for (buffer, _) in self.state.buffers.values() {
            buffer.destroy();
        }
    }
}
