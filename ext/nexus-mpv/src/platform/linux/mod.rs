//! Linux video surface backends (Wayland DMA-BUF / HDR subsurface with GTK4 GL fallback)
//! and transparent GPU-composited danmaku overlay.

mod danmaku_overlay;
mod gl;
mod hdr_plane;
pub(crate) mod output;
mod wayland;
mod wl_proxy;

use std::rc::Rc;

pub fn register_components(components: &nsh_platform_linux::Components) {
    components.register(
        "nexus/mpv-surface",
        Rc::new(|ctx| {
            if wayland::is_wayland_dmabuf_supported() {
                Box::new(wayland::MpvWaylandSurface::new(ctx))
            } else {
                Box::new(gl::MpvGlSurface::new(ctx))
            }
        }),
    );
    components.register(
        "nexus/danmaku-overlay",
        Rc::new(|ctx| Box::new(danmaku_overlay::DanmakuOverlaySurface::new(ctx))),
    );
}
