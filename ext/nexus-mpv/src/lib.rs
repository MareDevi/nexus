//! Nexus MPV playback extension (`nexus-mpv` nshm).
//!
//! Architecture:
//! - `mpv`: `libmpv` C FFI bindings, configuration/quality baseline, and bundled shaders
//! - `playback`: cross-platform playback orchestration, property observation, and event loop
//! - `platform::linux`: Wayland DMA-BUF/HDR subsurface (`gpu-next` + `wl-proxy`) and GTK4 GL fallback
//! - `platform::windows`: D3D11 + DirectComposition surface with HDR10 and Dolby Vision mapping

mod audio;
pub(crate) mod danmaku;
mod mpv;
mod platform;
#[cfg(any(target_os = "linux", windows))]
mod playback;
#[cfg(any(target_os = "linux", windows))]
mod playback_gate;

use nsh_core::prelude::*;

#[native_module("nexus-mpv")]
fn native(registry: &mut Registry) {
    registry.module::<MpvInfo>();
    registry.module::<audio::MpvAudio>();
}

/// Runtime probe for the linked `libmpv` playback engine.
#[module]
pub struct MpvInfo;

#[module]
impl MpvInfo {
    /// Returns the linked libmpv client API version, or "unsupported" if unavailable.
    pub fn api_version() -> String {
        mpv::client_api_version_string()
    }

    /// Returns whether the native video surface is compiled in.
    pub fn is_supported() -> bool {
        cfg!(any(target_os = "linux", windows))
    }

    /// Returns whether the native danmaku overlay is supported on this platform.
    pub fn is_danmaku_supported() -> bool {
        cfg!(target_os = "linux")
            || (cfg!(windows) && std::env::var_os("NEXUS_DISABLE_WINDOWS_DANMAKU").is_none())
    }

    /// Probes linked libmpv VapourSynth support, GPU vendor, managed vs-mlrt pack, and cache state (JSON).
    pub fn probe_rife_capabilities(args_json: String) -> String {
        mpv::probe_rife_capabilities_json(&args_json)
    }

    /// Pre-compiles and caches the 1080p TensorRT inference engine.
    pub async fn prewarm_rife_engine(args_json: String) -> String {
        mpv::prewarm_rife_engine_async(args_json).await
    }

    /// Returns live pre-cache state, elapsed seconds, and recent output log lines (JSON).
    pub fn get_prewarm_status() -> String {
        mpv::get_prewarm_status_json()
    }

    /// Runs an isolated subprocess real-inference self-test with timeout and user-facing error translation (JSON).
    pub async fn run_ai_self_test(args_json: String) -> String {
        mpv::run_ai_self_test_async(args_json).await
    }
}

#[native_components(linux)]
fn register_linux_components(components: &nsh_platform_linux::Components) {
    platform::linux::register_components(components);
}

#[native_components(windows)]
fn register_windows_components(components: &nsh_platform_windows::Components) {
    platform::windows::register_components(components);
}
