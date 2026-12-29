//! Windows Advanced Color. mpv owns the transfer function, DXGI labels the
//! corresponding pixels. Only the render thread resizes or presents buffers.
use super::*;
use windows::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{HMONITOR, MONITOR_DEFAULTTONULL, MonitorFromWindow},
};

const PQ: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
const SDR: DXGI_COLOR_SPACE_TYPE = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;

#[derive(Default)]
pub(super) struct Target {
    pub peak: Option<u32>,
    pub failure: Option<String>,
    pub presented: bool,
}

pub(super) fn resize(swap: &IDXGISwapChain1, w: u32, h: u32, hdr: bool) -> Result<()> {
    let format = if hdr {
        DXGI_FORMAT_R10G10B10A2_UNORM
    } else {
        DXGI_FORMAT_B8G8R8A8_UNORM
    };
    unsafe {
        swap.ResizeBuffers(0, w, h, format, Default::default())?;
        if hdr {
            let chain = swap.cast::<IDXGISwapChain3>()?;
            if chain.CheckColorSpaceSupport(PQ)?
                & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT.0 as u32
                == 0
            {
                return Err("DXGI cannot present HDR10 on this swap chain".into());
            }
            chain.SetColorSpace1(PQ)?;
        } else if let Ok(chain) = swap.cast::<IDXGISwapChain3>() {
            chain.SetColorSpace1(SDR)?;
        }
    }
    Ok(())
}

// A composition swap chain has no containing HWND. Match the host monitor
// across all adapters (including hybrid graphics laptops).
fn display_peak(monitor: HMONITOR, factory: &mut Option<IDXGIFactory2>) -> Option<u32> {
    if monitor.0.is_null() {
        return None;
    }
    unsafe {
        if !factory.as_ref().is_some_and(|f| f.IsCurrent().as_bool()) {
            *factory = CreateDXGIFactory2(Default::default()).ok();
        }
        let factory = factory.as_ref()?;
        for i in 0.. {
            let adapter = factory.EnumAdapters1(i).ok()?;
            for j in 0.. {
                let Ok(output) = adapter.EnumOutputs(j) else {
                    break;
                };
                let Ok(desc) = output.cast::<IDXGIOutput6>().and_then(|o| o.GetDesc1()) else {
                    continue;
                };
                if desc.Monitor == monitor {
                    if desc.ColorSpace != PQ {
                        return None;
                    }
                    return Some(if (100.0..=10000.0).contains(&desc.MaxLuminance) {
                        desc.MaxLuminance.round() as u32
                    } else {
                        1000
                    });
                }
            }
        }
    }
    None
}

const OPTIONS: [(&str, &str); 5] = [
    ("target-prim", "bt.2020"),
    ("target-trc", "pq"),
    ("target-peak", ""),
    ("video-output-levels", "full"),
    ("dither-depth", "10"),
];

// The libmpv GPU renderer discards the Dolby mapping. Apply the decoded
// RPU before rendering; the resulting frames are ordinary BT.2020 PQ.
const DOVI: &str = "libplacebo=apply_dolbyvision=yes:format=yuv420p10le:colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084";

fn dolby_filter(handle: *mut mpv_handle) -> String {
    // FFmpeg's Vulkan filter cannot consume a D3D11 decoder texture directly.
    // Copy back only hardware frames; software and *-copy already supply planes.
    let hw = unsafe { get_property_str(handle, "video-params/hw-pixelformat") };
    let input = match hw.as_deref() {
        Some("p010") => "hwdownload,format=p010le,",
        Some("nv12") => "hwdownload,format=nv12,",
        _ => "",
    };
    format!("@nexus-dv:lavfi=[{input}{DOVI}]")
}

pub(super) struct Output {
    window: HWND,
    last_monitor: isize,
    factory: Option<IDXGIFactory2>,
    saved: [String; OPTIONS.len()],
    failed: bool,
    filter: Option<String>,
    session_tag: SessionTag,
    last_stats: Value,
}

impl Output {
    pub fn new(handle: *mut mpv_handle) -> Self {
        Self {
            window: HWND::default(),
            last_monitor: 0,
            factory: None,
            saved: OPTIONS.map(|(name, _)| {
                unsafe { get_property_str(handle, name) }.unwrap_or_else(|| "auto".into())
            }),
            failed: false,
            filter: None,
            session_tag: SessionTag::default(),
            last_stats: Value::Null,
        }
    }

    pub fn set_window(&mut self, window: usize) {
        self.window = HWND(window as *mut _);
        self.last_monitor = 0;
        self.failed = false;
    }

    pub fn begin_load(&mut self, handle: *mut mpv_handle, tag: SessionTag) {
        self.session_tag = tag;
        self.last_stats = Value::Null;
        self.failed = false;
        self.clear_filter(handle);
    }

    fn clear_filter(&mut self, handle: *mut mpv_handle) {
        if self.filter.take().is_some() {
            let _ = unsafe { run_command(handle, &["vf", "remove", "@nexus-dv"]) };
        }
    }

    fn configure(
        &self,
        handle: *mut mpv_handle,
        peak: Option<u32>,
    ) -> std::result::Result<(), String> {
        let nits = peak.unwrap_or_default().to_string();
        for ((name, hdr), original) in OPTIONS.iter().zip(&self.saved) {
            let value = match peak {
                None => original.as_str(),
                Some(_) if *name == "target-peak" => &nits,
                Some(_) => hdr,
            };
            unsafe { set_property_str(handle, name, value)? };
        }
        Ok(())
    }

    pub fn refresh(
        &mut self,
        handle: *mut mpv_handle,
        target: &Mutex<Target>,
        ctx: &ComponentContext,
    ) -> bool {
        let matrix = unsafe { get_property_str(handle, "video-params/colormatrix") };
        let profile =
            unsafe { get_property_str(handle, "current-tracks/video/dolby-vision-profile") };
        let dv = matrix.as_deref() == Some("dolbyvision") || profile.is_some();
        let filter = (dv && matrix.is_some()).then(|| dolby_filter(handle));
        if filter != self.filter {
            self.clear_filter(handle);
            if let Some(graph) = filter {
                let result = unsafe { run_command(handle, &["vf", "pre", &graph]) };
                // Don't rebuild a rejected graph every poll. Retry on a new
                // load or a change of decoder format.
                self.filter = Some(graph);
                ctx.emit("debug", json!({"kind":"dolbyVision","error":result.err()}));
            }
        }
        let monitor = unsafe { MonitorFromWindow(self.window, MONITOR_DEFAULTTONULL) };
        let monitor_id = monitor.0 as isize;
        if monitor_id != 0 && monitor_id != self.last_monitor {
            self.last_monitor = monitor_id;
            self.failed = false;
        }
        let gamma = unsafe { get_property_str(handle, "video-out-params/gamma") };
        let peak = if !self.failed && matches!(gamma.as_deref(), Some("pq" | "hlg")) {
            display_peak(monitor, &mut self.factory)
        } else {
            None
        };
        let source = unsafe { get_property_str(handle, "video-params/gamma") };
        let configured = dv
            && unsafe { get_property_str(handle, "vf") }
                .is_some_and(|vf| vf.contains("@nexus-dv:"));

        // Read target state under a brief lock; never hold `target` across mpv FFI.
        let (current_peak, pending_failure, presented) = {
            let mut state = target.lock().unwrap_or_else(|e| e.into_inner());
            (state.peak, state.failure.take(), state.presented)
        };
        if current_peak == peak && pending_failure.is_none() {
            if presented && source.is_some() {
                let stats = json!({
                    "diagnosticId": self.session_tag.diagnostic_id,
                    "loadGeneration": self.session_tag.load_generation,
                    "sourceTrc": source,
                    "dolbyVision": dv,
                    "profile": profile,
                    "mappingConfigured": configured,
                    "backend": "D3D11",
                    "hdr": peak.is_some(),
                    "peakNits": peak,
                    "bitDepth": if peak.is_some() { 10 } else { 8 },
                });
                if stats != self.last_stats {
                    ctx.emit("output", stats.clone());
                    self.last_stats = stats;
                }
            }
            return false;
        }

        let error = pending_failure.or_else(|| self.configure(handle, peak).err());
        let committed_peak = if error.is_some() {
            self.failed = true;
            let _ = self.configure(handle, None);
            None
        } else {
            peak
        };
        {
            let mut state = target.lock().unwrap_or_else(|e| e.into_inner());
            state.presented = false;
            state.peak = committed_peak;
        }
        ctx.emit(
            "debug",
            json!({"kind":"windowsHdr","peakNits":committed_peak,"error":error}),
        );
        true
    }
}
