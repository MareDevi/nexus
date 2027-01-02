//! Linux video output & HDR/color-space status reporting, aligned with the
//! Windows `output` event (`MpvOutputEvent`).

#![cfg(target_os = "linux")]

use std::sync::{Arc, Mutex};

use nsh_platform_linux::ComponentContext;
use serde_json::{Value as JsonValue, json};

use crate::mpv::{self, mpv_handle};
use crate::playback::SessionTag;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinuxBackend {
    Wayland,
    OpenGl,
}

impl LinuxBackend {
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Wayland => "Wayland",
            Self::OpenGl => "OpenGL",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct CompositorColorFeedback {
    pub known: bool,
    pub hdr_active: bool,
    pub peak_nits: Option<u32>,
}

/// Evaluate compositor preferred image description info into effective HDR output
/// state and display peak luminance.
///
/// Compositors such as Umbriel may advertise a PQ container even on an SDR
/// desktop, while setting `target_luminance.max_lum` to SDR levels (e.g. 80
/// nits <= reference white 203 nits). Only when `target_luminance.max_lum`
/// exceeds the reference white is the physical output actively in HDR mode.
pub(crate) fn evaluate_compositor_feedback(
    is_hdr_tf: bool,
    reference_lum: Option<u32>,
    target_max_lum: Option<u32>,
) -> CompositorColorFeedback {
    if !is_hdr_tf {
        return CompositorColorFeedback {
            known: true,
            hdr_active: false,
            peak_nits: None,
        };
    }

    let ref_lum = reference_lum.filter(|&v| v > 0).unwrap_or(203);
    match target_max_lum.filter(|&v| v > 0) {
        Some(target_max) if target_max > ref_lum => CompositorColorFeedback {
            known: true,
            hdr_active: true,
            peak_nits: (100..=10000).contains(&target_max).then_some(target_max),
        },
        Some(_) => CompositorColorFeedback {
            known: true,
            hdr_active: false,
            peak_nits: None,
        },
        None => CompositorColorFeedback {
            known: true,
            hdr_active: true,
            peak_nits: None,
        },
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct FrameOutputState {
    pub presented: bool,
    pub rec2100_pq: bool,
    pub bit_depth: u8,
    pub compositor_feedback: CompositorColorFeedback,
}

const fn fourcc(a: u8, b: u8, c: u8, d: u8) -> u32 {
    (a as u32) | ((b as u32) << 8) | ((c as u32) << 16) | ((d as u32) << 24)
}

/// Infer output bit depth from a DRM fourcc format code.
pub(crate) fn bit_depth_for_drm_fourcc(format: u32, rec2100_pq: bool) -> u8 {
    match format {
        // 16-bit half-float / 16-bit integer formats
        f if f == fourcc(b'A', b'B', b'4', b'H')
            || f == fourcc(b'X', b'B', b'4', b'H')
            || f == fourcc(b'A', b'R', b'4', b'H')
            || f == fourcc(b'X', b'R', b'4', b'H')
            || f == fourcc(b'A', b'B', b'4', b'8')
            || f == fourcc(b'X', b'B', b'4', b'8')
            || f == fourcc(b'P', b'0', b'1', b'6') =>
        {
            16
        }
        // 10-bit packed RGB / 10-bit YUV formats
        f if f == fourcc(b'A', b'R', b'3', b'0')
            || f == fourcc(b'X', b'R', b'3', b'0')
            || f == fourcc(b'A', b'B', b'3', b'0')
            || f == fourcc(b'X', b'B', b'3', b'0')
            || f == fourcc(b'R', b'A', b'3', b'0')
            || f == fourcc(b'R', b'X', b'3', b'0')
            || f == fourcc(b'B', b'A', b'3', b'0')
            || f == fourcc(b'B', b'X', b'3', b'0')
            || f == fourcc(b'P', b'0', b'1', b'0') =>
        {
            10
        }
        // Common 8-bit RGB / YUV formats
        f if f == fourcc(b'A', b'R', b'2', b'4')
            || f == fourcc(b'X', b'R', b'2', b'4')
            || f == fourcc(b'A', b'B', b'2', b'4')
            || f == fourcc(b'X', b'B', b'2', b'4')
            || f == fourcc(b'R', b'A', b'2', b'4')
            || f == fourcc(b'R', b'X', b'2', b'4')
            || f == fourcc(b'B', b'A', b'2', b'4')
            || f == fourcc(b'B', b'X', b'2', b'4')
            || f == fourcc(b'N', b'V', b'1', b'2')
            || f == fourcc(b'Y', b'U', b'1', b'2')
            || f == fourcc(b'Y', b'V', b'1', b'2') =>
        {
            8
        }
        _ => {
            if rec2100_pq {
                10
            } else {
                8
            }
        }
    }
}

fn resolve_wayland_hdr(rec2100_pq: bool, feedback: CompositorColorFeedback) -> (bool, Option<u32>) {
    if !rec2100_pq {
        return (false, None);
    }
    if feedback.known {
        (
            feedback.hdr_active,
            if feedback.hdr_active {
                feedback.peak_nits
            } else {
                None
            },
        )
    } else {
        (true, None)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_output_payload(
    tag: SessionTag,
    source_trc: &str,
    dolby_vision: bool,
    profile: Option<&str>,
    mapping_configured: bool,
    backend: LinuxBackend,
    hdr: bool,
    peak_nits: Option<u32>,
    bit_depth: u8,
) -> JsonValue {
    json!({
        "diagnosticId": tag.diagnostic_id,
        "loadGeneration": tag.load_generation,
        "sourceTrc": source_trc,
        "dolbyVision": dolby_vision,
        "profile": profile,
        "mappingConfigured": mapping_configured,
        "backend": backend.label(),
        "hdr": hdr,
        "peakNits": peak_nits,
        "bitDepth": bit_depth,
    })
}

pub(crate) struct OutputTracker {
    backend: LinuxBackend,
    frame_state: Option<Arc<Mutex<FrameOutputState>>>,
    last_stats: JsonValue,
}

impl OutputTracker {
    pub(crate) fn wayland(frame_state: Arc<Mutex<FrameOutputState>>) -> Self {
        Self {
            backend: LinuxBackend::Wayland,
            frame_state: Some(frame_state),
            last_stats: JsonValue::Null,
        }
    }

    pub(crate) fn opengl() -> Self {
        Self {
            backend: LinuxBackend::OpenGl,
            frame_state: None,
            last_stats: JsonValue::Null,
        }
    }

    pub(crate) fn reset(&mut self) {
        self.last_stats = JsonValue::Null;
        if let Some(state) = &self.frame_state {
            let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
            guard.presented = false;
        }
    }

    pub(crate) fn refresh(
        &mut self,
        handle: *mut mpv_handle,
        tag: SessionTag,
        loaded: bool,
        ctx: &ComponentContext,
    ) {
        if !loaded {
            return;
        }
        let Some(source) = (unsafe { mpv::get_property_str(handle, "video-params/gamma") }) else {
            return;
        };

        let (hdr, bit_depth, peak_nits) = match &self.frame_state {
            Some(state) => {
                let guard = state.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.presented {
                    return;
                }
                let depth = if guard.bit_depth > 0 {
                    guard.bit_depth
                } else if guard.rec2100_pq {
                    10
                } else {
                    8
                };
                let (hdr, peak_nits) =
                    resolve_wayland_hdr(guard.rec2100_pq, guard.compositor_feedback);
                (hdr, depth, peak_nits)
            }
            None => (false, 8, None),
        };

        let matrix = unsafe { mpv::get_property_str(handle, "video-params/colormatrix") };
        let profile =
            unsafe { mpv::get_property_str(handle, "current-tracks/video/dolby-vision-profile") };
        let dv = matrix.as_deref() == Some("dolbyvision") || profile.is_some();
        let mapping_configured = match self.backend {
            // `vo=gpu-next` handles Dolby Vision mapping natively via libplacebo.
            LinuxBackend::Wayland => dv,
            LinuxBackend::OpenGl => {
                dv && unsafe { mpv::get_property_str(handle, "vf") }
                    .is_some_and(|vf| vf.contains("libplacebo"))
            }
        };

        let stats = build_output_payload(
            tag,
            &source,
            dv,
            profile.as_deref(),
            mapping_configured,
            self.backend,
            hdr,
            peak_nits,
            bit_depth,
        );
        if stats != self.last_stats {
            ctx.emit("output", stats.clone());
            self.last_stats = stats;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bit_depth_maps_common_drm_fourccs() {
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'A', b'R', b'2', b'4'), false),
            8
        );
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'X', b'B', b'2', b'4'), false),
            8
        );
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'A', b'R', b'3', b'0'), true),
            10
        );
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'X', b'B', b'3', b'0'), true),
            10
        );
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'A', b'B', b'4', b'H'), true),
            16
        );
        assert_eq!(
            bit_depth_for_drm_fourcc(fourcc(b'X', b'B', b'4', b'H'), true),
            16
        );
        assert_eq!(bit_depth_for_drm_fourcc(0, true), 10);
        assert_eq!(bit_depth_for_drm_fourcc(0, false), 8);
    }

    #[test]
    fn compositor_feedback_distinguishes_sdr_desktop_and_auto_hdr() {
        // Umbriel windowed desktop: PQ container with SDR target_luminance (80 nits <= 203 ref)
        let sdr_desktop = evaluate_compositor_feedback(true, Some(203), Some(80));
        assert!(sdr_desktop.known);
        assert!(!sdr_desktop.hdr_active);
        assert_eq!(sdr_desktop.peak_nits, None);
        assert_eq!(resolve_wayland_hdr(true, sdr_desktop), (false, None));

        // Umbriel fullscreen auto-HDR: PQ with real display peak (e.g. 600 nits > 203 ref)
        let auto_hdr = evaluate_compositor_feedback(true, Some(203), Some(600));
        assert!(auto_hdr.known);
        assert!(auto_hdr.hdr_active);
        assert_eq!(auto_hdr.peak_nits, Some(600));
        assert_eq!(resolve_wayland_hdr(true, auto_hdr), (true, Some(600)));

        // SDR source on an HDR display still reports SDR output
        assert_eq!(resolve_wayland_hdr(false, auto_hdr), (false, None));

        // Standard SDR compositor (gamma22/sRGB)
        let sdr_tf = evaluate_compositor_feedback(false, Some(203), Some(203));
        assert!(!sdr_tf.hdr_active);
        assert_eq!(sdr_tf.peak_nits, None);

        // Unknown feedback falls back to surface PQ state without bogus 10000 nits peak
        assert_eq!(
            resolve_wayland_hdr(true, CompositorColorFeedback::default()),
            (true, None)
        );
    }

    #[test]
    fn build_output_payload_matches_windows_schema() {
        let mut tag = SessionTag::default();
        tag.diagnostic_id = 7;
        tag.load_generation = 2;
        let payload = build_output_payload(
            tag,
            "pq",
            true,
            Some("8"),
            true,
            LinuxBackend::Wayland,
            true,
            Some(1000),
            10,
        );
        assert_eq!(payload["diagnosticId"], 7);
        assert_eq!(payload["loadGeneration"], 2);
        assert_eq!(payload["sourceTrc"], "pq");
        assert_eq!(payload["dolbyVision"], true);
        assert_eq!(payload["profile"], "8");
        assert_eq!(payload["mappingConfigured"], true);
        assert_eq!(payload["backend"], "Wayland");
        assert_eq!(payload["hdr"], true);
        assert_eq!(payload["peakNits"], 1000);
        assert_eq!(payload["bitDepth"], 10);
    }
}
