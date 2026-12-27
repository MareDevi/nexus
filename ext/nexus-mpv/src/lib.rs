//! Nexus MPV playback extension (`nexus-mpv` nshm).
//!
//! Registers:
//! - JS module `MpvInfo` (runtime libmpv capability & API version probe)
//! - Linux Wayland and GTK 4 OpenGL video surfaces
//! - Windows DirectComposition surface backed by the libmpv D3D11 Render API

mod gl_surface;
#[cfg(target_os = "linux")]
mod hdr_plane;
mod mpv_ffi;
#[cfg(any(target_os = "linux", windows))]
mod playback;
#[cfg(windows)]
mod windows_surface;
#[cfg(target_os = "linux")]
mod wl_proxy;
#[cfg(target_os = "linux")]
mod wl_surface;

use nsh_core::prelude::*;

#[native_module("nexus-mpv")]
fn native(registry: &mut Registry) {
    registry.module::<MpvInfo>();
}

/// Runtime probe for the linked `libmpv` playback engine.
#[module]
pub struct MpvInfo;

#[module]
impl MpvInfo {
    /// Returns the linked libmpv client API version, or "unsupported" if unavailable.
    pub fn api_version() -> String {
        mpv_ffi::client_api_version_string()
    }

    /// Returns whether the native video surface is compiled in.
    pub fn is_supported() -> bool {
        cfg!(any(target_os = "linux", windows))
    }
}

#[native_components(linux)]
fn register_linux_components(components: &nsh_platform_linux::Components) {
    use std::rc::Rc;

    components.register(
        "nexus/mpv-surface",
        Rc::new(|ctx| {
            if wl_surface::is_wayland_dmabuf_supported() {
                Box::new(wl_surface::MpvWaylandSurface::new(ctx))
            } else {
                Box::new(gl_surface::MpvGlSurface::new(ctx))
            }
        }),
    );
}

#[native_components(windows)]
fn register_windows_components(components: &nsh_platform_windows::Components) {
    components.register(
        "nexus/mpv-surface",
        std::rc::Rc::new(|ctx| Box::new(windows_surface::WindowsSurface::new(ctx))),
    );
}
