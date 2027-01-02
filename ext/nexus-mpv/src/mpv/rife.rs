//! Layered frame interpolation via `libmpv` native temporal resampling and
//! managed `vs-mlrt` C++ VapourSynth backends (`vstrt`, `vsncnn`, `vsov`, `vsort-dml`).
//!
//! Responsibilities:
//! 1. Probe linked `libmpv` VapourSynth support, host GPU vendor, installed AI packs,
//!    and persistent engine cache state (`vstrt`).
//! 2. Resolve the optimal inference backend across NVIDIA, AMD, and Intel on Linux/Windows.
//! 3. Apply `Off`, `NativeSmooth` (`interpolation=yes` + `tscale=oversample`), or `Ai`
//!    (managed `vs-mlrt` `.vpy` + `hwdec=auto-copy`) while restoring prior mpv properties cleanly.
//! 4. Pre-cache TensorRT (`vstrt`) 1080p engines using the managed runtime.

use std::fs;
use std::future::Future;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread;
use std::time::{Duration, Instant};

use nexus_diagnostics::{Event, record};
use serde_json::{Value as JsonValue, json};

use crate::mpv::{self, mpv_handle};

#[derive(Debug, Default)]
struct SavedPlaybackState {
    hwdec: Option<String>,
    video_sync: Option<String>,
    interpolation: Option<String>,
    tscale: Option<String>,
}

static SAVED_STATE: Mutex<SavedPlaybackState> = Mutex::new(SavedPlaybackState {
    hwdec: None,
    video_sync: None,
    interpolation: None,
    tscale: None,
});

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterpolationTier {
    Off,
    NativeSmooth,
    Ai,
}

impl InterpolationTier {
    pub fn from_str(raw: &str) -> Self {
        match raw.trim() {
            "native-smooth" | "native" => Self::NativeSmooth,
            "ai" => Self::Ai,
            _ => Self::Off,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GpuVendor {
    Nvidia,
    Amd,
    Intel,
    Unknown,
}

impl GpuVendor {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Nvidia => "nvidia",
            Self::Amd => "amd",
            Self::Intel => "intel",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOs {
    Linux,
    Windows,
}

impl TargetOs {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InferenceBackend {
    Auto,
    Vstrt,
    Vsncnn,
    Vsov,
    VsortDml,
}

impl InferenceBackend {
    pub fn from_str(raw: &str) -> Self {
        match raw.trim() {
            "vstrt" => Self::Vstrt,
            "vsncnn" => Self::Vsncnn,
            "vsov" => Self::Vsov,
            "vsort-dml" => Self::VsortDml,
            _ => Self::Auto,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolvedBackend {
    Vstrt,
    Vsncnn,
    Vsov,
    VsortDml,
}

impl ResolvedBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vstrt => "vstrt",
            Self::Vsncnn => "vsncnn",
            Self::Vsov => "vsov",
            Self::VsortDml => "vsort-dml",
        }
    }

    /// Returns true when this backend compiles and caches an engine or graph on disk.
    pub fn requires_cache(self) -> bool {
        matches!(self, Self::Vstrt)
    }

    /// Returns the fallback backend when this backend's pack is unavailable or fails.
    pub fn fallback(self) -> Option<Self> {
        match self {
            Self::Vstrt | Self::Vsov | Self::VsortDml => Some(Self::Vsncnn),
            Self::Vsncnn => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QualityTier {
    Balanced,
    High,
}

impl QualityTier {
    pub fn from_str(raw: &str) -> Self {
        match raw.trim() {
            "high" => Self::High,
            _ => Self::Balanced,
        }
    }

    pub fn model_id(self) -> &'static str {
        match self {
            Self::Balanced => "rife-v4.22-lite",
            Self::High => "rife-v4.26",
        }
    }

    fn onnx_file(self) -> &'static str {
        match self {
            Self::Balanced => "rife_v4.22_lite.onnx",
            Self::High => "rife_v4.26.onnx",
        }
    }

    pub fn vsmlrt_model_enum(self) -> &'static str {
        match self {
            Self::Balanced => "RIFEModel.v4_22_lite",
            Self::High => "RIFEModel.v4_26",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RifeScriptConfig {
    pub tier: InterpolationTier,
    pub mode: String, // "2x" | "60fps"
    pub quality: QualityTier,
    pub backend: InferenceBackend,
    pub scene_threshold: String,
    pub bypass_above_1080p: bool,
}

impl Default for RifeScriptConfig {
    fn default() -> Self {
        Self {
            tier: InterpolationTier::Off,
            mode: "2x".to_owned(),
            quality: QualityTier::Balanced,
            backend: InferenceBackend::Auto,
            scene_threshold: "0.15".to_owned(),
            bypass_above_1080p: true,
        }
    }
}

impl RifeScriptConfig {
    pub fn from_json(args: &JsonValue) -> Self {
        let mut cfg = Self::default();
        if let Some(tier_str) = args.get("tier").and_then(JsonValue::as_str) {
            cfg.tier = InterpolationTier::from_str(tier_str);
        } else if args
            .get("enabled")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false)
        {
            cfg.tier = InterpolationTier::Ai;
        }
        if let Some(m) = args.get("mode").and_then(JsonValue::as_str)
            && matches!(m, "2x" | "60fps")
        {
            cfg.mode = m.to_owned();
        }
        if let Some(q) = args.get("quality").and_then(JsonValue::as_str) {
            cfg.quality = QualityTier::from_str(q);
        }
        if let Some(b) = args.get("backend").and_then(JsonValue::as_str) {
            cfg.backend = InferenceBackend::from_str(b);
        }
        if let Some(sc) = args.get("sceneThreshold").and_then(JsonValue::as_f64)
            && sc.is_finite()
        {
            cfg.scene_threshold = format!("{:.2}", sc.clamp(0.05, 0.5));
        }
        if let Some(bypass) = args.get("bypassAbove1080p").and_then(JsonValue::as_bool) {
            cfg.bypass_above_1080p = bypass;
        }
        cfg
    }
}

/// Resolves the concrete inference backend for a given OS, GPU vendor, and user override.
pub fn resolve_backend(
    os: TargetOs,
    gpu: GpuVendor,
    requested: InferenceBackend,
) -> ResolvedBackend {
    match requested {
        InferenceBackend::Vstrt => ResolvedBackend::Vstrt,
        InferenceBackend::Vsncnn => ResolvedBackend::Vsncnn,
        InferenceBackend::Vsov => ResolvedBackend::Vsov,
        InferenceBackend::VsortDml => ResolvedBackend::VsortDml,
        InferenceBackend::Auto => match (os, gpu) {
            (_, GpuVendor::Nvidia) => ResolvedBackend::Vstrt,
            (TargetOs::Windows, GpuVendor::Amd) => ResolvedBackend::VsortDml,
            (TargetOs::Linux, GpuVendor::Amd) => ResolvedBackend::Vsncnn,
            (_, GpuVendor::Intel) => ResolvedBackend::Vsov,
            (_, GpuVendor::Unknown) => ResolvedBackend::Vsncnn,
        },
    }
}

pub fn resolve_ai_packs_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg).join("nexus").join("ai-packs");
        }
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home).join(".local/share/nexus/ai-packs");
        }
    }
    #[cfg(windows)]
    {
        if let Ok(app_data) = std::env::var("LOCALAPPDATA")
            && !app_data.trim().is_empty()
        {
            return PathBuf::from(app_data).join("Nexus").join("ai-packs");
        }
    }
    std::env::temp_dir().join("nexus-ai-packs")
}

fn sanitize_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    let mut last_dash = false;
    for ch in raw.trim().chars() {
        if out.len() >= 48 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "unknown".to_owned()
    } else {
        trimmed
    }
}

fn read_installed_json(packs_dir: &Path) -> Option<JsonValue> {
    let raw = fs::read_to_string(packs_dir.join("installed.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn active_runtime_version(packs_dir: &Path) -> String {
    read_installed_json(packs_dir)
        .and_then(|v| {
            v.get("runtime")
                .and_then(|r| r.get("active"))
                .and_then(JsonValue::as_str)
                .map(str::to_owned)
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "legacy".to_owned())
}

pub fn active_backend_version(packs_dir: &Path, backend: ResolvedBackend) -> String {
    read_installed_json(packs_dir)
        .and_then(|v| {
            v.get("backends")
                .and_then(|b| b.get(backend.as_str()))
                .and_then(|e| e.get("active"))
                .and_then(JsonValue::as_str)
                .map(str::to_owned)
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "legacy".to_owned())
}

pub fn active_runtime_dir(packs_dir: &Path) -> PathBuf {
    let base = packs_dir.join("runtime");
    if let Some(ver) = read_installed_json(packs_dir).and_then(|v| {
        v.get("runtime")
            .and_then(|r| r.get("active"))
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    }) {
        let versioned = base.join(&ver);
        if versioned.is_dir() {
            return versioned;
        }
    }
    base
}

pub fn active_backend_dir(packs_dir: &Path, backend: ResolvedBackend) -> PathBuf {
    let base = packs_dir.join("backends").join(backend.as_str());
    if let Some(ver) = read_installed_json(packs_dir).and_then(|v| {
        v.get("backends")
            .and_then(|b| b.get(backend.as_str()))
            .and_then(|e| e.get("active"))
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    }) {
        let versioned = base.join(&ver);
        if versioned.is_dir() {
            return versioned;
        }
    }
    base
}

pub fn active_model_dir(packs_dir: &Path, quality: QualityTier) -> PathBuf {
    let base = packs_dir.join("models").join(quality.model_id());
    if let Some(ver) = read_installed_json(packs_dir).and_then(|v| {
        v.get("models")
            .and_then(|m| m.get(quality.model_id()))
            .and_then(|e| e.get("active"))
            .and_then(JsonValue::as_str)
            .map(str::to_owned)
    }) {
        let versioned = base.join(&ver);
        if versioned.is_dir() {
            return versioned;
        }
    }
    base
}

/// Returns a human-readable GPU model name when available (e.g. "NVIDIA GeForce RTX 4060"),
/// falling back to empty string so UI can display the vendor name cleanly.
pub fn probe_gpu_name(gpu: GpuVendor) -> String {
    #[cfg(target_os = "linux")]
    {
        if gpu == GpuVendor::Nvidia
            && let Ok(entries) = fs::read_dir("/proc/driver/nvidia/gpus")
        {
            for entry in entries.flatten() {
                let info_path = entry.path().join("information");
                if let Ok(text) = fs::read_to_string(info_path) {
                    for line in text.lines() {
                        if let Some(rest) = line.strip_prefix("Model:") {
                            let model = rest.trim();
                            if !model.is_empty() {
                                return model.to_owned();
                            }
                        }
                    }
                }
            }
        }
        String::new()
    }
    #[cfg(windows)]
    {
        use windows::Win32::Graphics::Gdi::{DISPLAY_DEVICEW, EnumDisplayDevicesW};
        let mut idx = 0u32;
        loop {
            let mut dev = DISPLAY_DEVICEW {
                cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                ..Default::default()
            };
            let ok = unsafe { EnumDisplayDevicesW(None, idx, &mut dev, 0) }.as_bool();
            if !ok {
                break;
            }
            idx += 1;
            let end = dev
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dev.DeviceString.len());
            let label = String::from_utf16_lossy(&dev.DeviceString[..end])
                .trim()
                .to_owned();
            let lower = label.to_ascii_lowercase();
            let matches = match gpu {
                GpuVendor::Nvidia => lower.contains("nvidia"),
                GpuVendor::Amd => lower.contains("amd") || lower.contains("radeon"),
                GpuVendor::Intel => lower.contains("intel"),
                GpuVendor::Unknown => !lower.is_empty(),
            };
            if matches {
                return label;
            }
        }
        String::new()
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        let _ = gpu;
        String::new()
    }
}

/// Returns a filesystem-safe GPU + driver fingerprint used to isolate compiled engine caches.
pub fn probe_gpu_fingerprint(gpu: GpuVendor) -> String {
    #[cfg(target_os = "linux")]
    {
        let mut device_id = String::new();
        if let Ok(entries) = fs::read_dir("/sys/class/drm") {
            let target_vendor = match gpu {
                GpuVendor::Nvidia => Some("0x10de"),
                GpuVendor::Amd => Some("0x1002"),
                GpuVendor::Intel => Some("0x8086"),
                GpuVendor::Unknown => None,
            };
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if !name_str.starts_with("card") || name_str.contains('-') {
                    continue;
                }
                let v = fs::read_to_string(entry.path().join("device/vendor"))
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase();
                if target_vendor.is_none_or(|tv| tv == v) {
                    if let Ok(dev) = fs::read_to_string(entry.path().join("device/device")) {
                        let d = dev.trim().to_ascii_lowercase();
                        if !d.is_empty() {
                            device_id = d;
                            break;
                        }
                    }
                }
            }
        }
        let driver = if gpu == GpuVendor::Nvidia {
            fs::read_to_string("/sys/module/nvidia/version")
                .ok()
                .map(|s| s.trim().to_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let combined = match (device_id.is_empty(), driver.is_empty()) {
            (false, false) => format!("{}-{}-{}", gpu.as_str(), device_id, driver),
            (false, true) => format!("{}-{}", gpu.as_str(), device_id),
            (true, false) => format!("{}-{}", gpu.as_str(), driver),
            (true, true) => gpu.as_str().to_owned(),
        };
        sanitize_path_segment(&combined)
    }
    #[cfg(windows)]
    {
        use windows::Win32::Graphics::Gdi::{DISPLAY_DEVICEW, EnumDisplayDevicesW};
        let mut idx = 0u32;
        loop {
            let mut dev = DISPLAY_DEVICEW {
                cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                ..Default::default()
            };
            let ok = unsafe { EnumDisplayDevicesW(None, idx, &mut dev, 0) }.as_bool();
            if !ok {
                break;
            }
            idx += 1;
            let end = dev
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dev.DeviceString.len());
            let label = String::from_utf16_lossy(&dev.DeviceString[..end]);
            let lower = label.to_ascii_lowercase();
            let matches = match gpu {
                GpuVendor::Nvidia => lower.contains("nvidia"),
                GpuVendor::Amd => lower.contains("amd") || lower.contains("radeon"),
                GpuVendor::Intel => lower.contains("intel"),
                GpuVendor::Unknown => !lower.trim().is_empty(),
            };
            if matches {
                return sanitize_path_segment(&label);
            }
        }
        sanitize_path_segment(gpu.as_str())
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        sanitize_path_segment(gpu.as_str())
    }
}

pub fn backend_cache_dir_for(
    packs_dir: &Path,
    gpu_fingerprint: &str,
    backend: ResolvedBackend,
    backend_version: &str,
    quality: QualityTier,
) -> PathBuf {
    let dir = packs_dir
        .join("cache")
        .join(sanitize_path_segment(gpu_fingerprint))
        .join(format!(
            "{}-{}",
            backend.as_str(),
            sanitize_path_segment(backend_version)
        ))
        .join(quality.model_id());
    // Preserve existing engines for the original matching release. A separately
    // upgraded or rolled-back model must not reuse a plan for different weights.
    let model = active_model_dir(packs_dir, quality);
    let slot = model
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or_default();
    if slot == quality.model_id() || slot == backend_version {
        dir
    } else {
        dir.join(sanitize_path_segment(slot))
    }
}

pub fn is_runtime_installed(packs_dir: &Path) -> bool {
    let runtime_dir = active_runtime_dir(packs_dir);
    resolve_managed_python(packs_dir).is_file()
        && runtime_dir.join("vsmlrt.py").is_file()
        && (!cfg!(windows)
            || [
                "python3.dll",
                "Lib/site-packages/vapoursynth/vsscript.dll",
                "Lib/site-packages/vapoursynth/vapoursynth.pyd",
            ]
            .iter()
            .all(|file| runtime_dir.join(file).is_file()))
}

pub fn is_backend_installed(packs_dir: &Path, backend: ResolvedBackend) -> bool {
    let dir = active_backend_dir(packs_dir, backend);
    if cfg!(windows) {
        let files: &[&str] = match backend {
            ResolvedBackend::Vstrt => &[
                "vstrt.dll",
                "vsmlrt-cuda/trtexec.exe",
                "vsmlrt-cuda/nvinfer_10.dll",
                "vsmlrt-cuda/nvinfer_plugin_10.dll",
                "vsmlrt-cuda/nvonnxparser_10.dll",
            ],
            ResolvedBackend::VsortDml => {
                &["vsort.dll", "vsort/DirectML.dll", "vsort/onnxruntime.dll"]
            }
            ResolvedBackend::Vsncnn => {
                return native_ncnn_root(&dir, QualityTier::Balanced).is_some();
            }
            ResolvedBackend::Vsov => &["vsov.dll", "vsov/openvino.dll"],
        };
        return files.iter().all(|file| dir.join(file).is_file());
    }
    match backend {
        ResolvedBackend::Vstrt => {
            dir.join("libvstrt.so").is_file() && dir.join("trtexec").is_file()
        }
        ResolvedBackend::Vsncnn => {
            #[cfg(target_os = "linux")]
            {
                native_ncnn_root(&dir, QualityTier::Balanced).is_some()
            }
            #[cfg(not(target_os = "linux"))]
            {
                dir.join("libvsncnn.so").is_file()
            }
        }
        ResolvedBackend::Vsov => dir.join("libvsov.so").is_file(),
        ResolvedBackend::VsortDml => false,
    }
}

fn is_model_installed(packs_dir: &Path, backend: ResolvedBackend, quality: QualityTier) -> bool {
    if backend == ResolvedBackend::Vsncnn {
        return native_ncnn_root(&active_backend_dir(packs_dir, backend), quality).is_some();
    }
    active_model_dir(packs_dir, quality)
        .join("rife")
        .join(quality.onnx_file())
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
}

pub fn probe_gpu_vendor() -> GpuVendor {
    #[cfg(target_os = "linux")]
    {
        let Ok(entries) = fs::read_dir("/sys/class/drm") else {
            return GpuVendor::Unknown;
        };
        let mut best = GpuVendor::Unknown;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if !name_str.starts_with("card") || name_str.contains('-') {
                continue;
            }
            let vendor_path = entry.path().join("device/vendor");
            let Ok(raw) = fs::read_to_string(vendor_path) else {
                continue;
            };
            let found = match raw.trim().to_ascii_lowercase().as_str() {
                "0x10de" => GpuVendor::Nvidia,
                "0x1002" => GpuVendor::Amd,
                "0x8086" => GpuVendor::Intel,
                _ => GpuVendor::Unknown,
            };
            // Prefer discrete GPU when hybrid graphics are present (Nvidia > Amd > Intel).
            best = match (best, found) {
                (GpuVendor::Nvidia, _) | (_, GpuVendor::Nvidia) => GpuVendor::Nvidia,
                (GpuVendor::Amd, _) | (_, GpuVendor::Amd) => GpuVendor::Amd,
                (GpuVendor::Intel, _) | (_, GpuVendor::Intel) => GpuVendor::Intel,
                _ => GpuVendor::Unknown,
            };
        }
        best
    }
    #[cfg(windows)]
    {
        use windows::Win32::Graphics::Gdi::{DISPLAY_DEVICEW, EnumDisplayDevicesW};
        let mut best = GpuVendor::Unknown;
        let mut idx = 0u32;
        loop {
            let mut dev = DISPLAY_DEVICEW {
                cb: std::mem::size_of::<DISPLAY_DEVICEW>() as u32,
                ..Default::default()
            };
            let ok = unsafe { EnumDisplayDevicesW(None, idx, &mut dev, 0) }.as_bool();
            if !ok {
                break;
            }
            idx += 1;
            let end = dev
                .DeviceString
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(dev.DeviceString.len());
            let label = String::from_utf16_lossy(&dev.DeviceString[..end]).to_ascii_lowercase();
            let found = if label.contains("nvidia") {
                GpuVendor::Nvidia
            } else if label.contains("amd") || label.contains("radeon") {
                GpuVendor::Amd
            } else if label.contains("intel") {
                GpuVendor::Intel
            } else {
                GpuVendor::Unknown
            };
            best = match (best, found) {
                (GpuVendor::Nvidia, _) | (_, GpuVendor::Nvidia) => GpuVendor::Nvidia,
                (GpuVendor::Amd, _) | (_, GpuVendor::Amd) => GpuVendor::Amd,
                (GpuVendor::Intel, _) | (_, GpuVendor::Intel) => GpuVendor::Intel,
                _ => GpuVendor::Unknown,
            };
        }
        best
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        GpuVendor::Unknown
    }
}

/// Probes whether the linked `libmpv` has VapourSynth filter support compiled in.
pub fn probe_mpv_vapoursynth_support() -> bool {
    unsafe {
        #[cfg(target_os = "linux")]
        {
            libc::setlocale(libc::LC_NUMERIC, c"C".as_ptr());
        }
        let handle = mpv::mpv_create();
        if handle.is_null() {
            return false;
        }
        let _ = mpv::set_option_str(handle, "vo", "null");
        let _ = mpv::set_option_str(handle, "ao", "null");
        let _ = mpv::set_option_str(handle, "config", "no");
        let supported = if mpv::mpv_initialize(handle) >= 0 {
            mpv::get_property_str(handle, "vf-help")
                .map(|help| help.contains("vapoursynth"))
                .unwrap_or(false)
                || mpv::set_property_str(handle, "vf", "vapoursynth=file=").is_ok()
        } else {
            false
        };
        mpv::mpv_terminate_destroy(handle);
        supported
    }
}

fn count_cached_engines(cache_dir: &Path, quality: QualityTier) -> usize {
    // Match vsmlrt.trtexec's minimum reusable size and our padded 1080p profile.
    let prefix = format!("{}.1920x1088_fp16_", quality.onnx_file());
    // Windows defaults to CRC32 filenames. Only trust the engine actually used
    // by the successful 1080p probe, never a 256x128 self-test in the same folder.
    let verified = fs::read_to_string(cache_dir.join(format!("{prefix}verified")))
        .ok()
        .filter(|name| {
            name.strip_suffix(".engine").is_some_and(|hash| {
                (1..=8).contains(&hash.len()) && hash.bytes().all(|c| c.is_ascii_hexdigit())
            })
        });
    fs::read_dir(cache_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                (name.starts_with(&prefix) && name.ends_with(".engine"))
                    || verified.as_deref() == Some(name)
            }) && entry
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() >= 1024)
        })
        .count()
}

/// Returns a JSON report of linked `libmpv` VapourSynth support, detected GPU vendor,
/// recommended `vs-mlrt` backend, installed managed packs, and persistent cache state.
pub fn probe_rife_capabilities_json(args: &str) -> String {
    let cfg = RifeScriptConfig::from_json(&serde_json::from_str(args).unwrap_or_default());
    let packs_dir = resolve_ai_packs_dir();
    let mpv_vs = probe_mpv_vapoursynth_support();
    let gpu = probe_gpu_vendor();
    let os = TargetOs::current();
    let recommended = resolve_backend(os, gpu, InferenceBackend::Auto);
    let runtime_installed = is_runtime_installed(&packs_dir);
    let installed_backends: Vec<&'static str> = [
        ResolvedBackend::Vstrt,
        ResolvedBackend::Vsncnn,
        ResolvedBackend::Vsov,
        ResolvedBackend::VsortDml,
    ]
    .into_iter()
    .filter(|&b| is_backend_installed(&packs_dir, b))
    .map(ResolvedBackend::as_str)
    .collect();
    let active_backend = select_backend(&packs_dir, gpu, cfg.backend);
    let lite_model_installed =
        is_model_installed(&packs_dir, active_backend, QualityTier::Balanced);
    let high_model_installed = is_model_installed(&packs_dir, active_backend, QualityTier::High);
    let gpu_name = probe_gpu_name(gpu);
    let gpu_fp = probe_gpu_fingerprint(gpu);
    let runtime_version = active_runtime_version(&packs_dir);
    let cache_dir = backend_cache_dir_for(
        &packs_dir,
        &gpu_fp,
        active_backend,
        &active_backend_version(&packs_dir, active_backend),
        cfg.quality,
    );
    let cached_engines = if active_backend.requires_cache() {
        count_cached_engines(&cache_dir, cfg.quality)
    } else {
        0
    };

    json!({
        "mpvVapourSynthSupported": mpv_vs,
        "gpuVendor": gpu.as_str(),
        "gpuName": gpu_name,
        "gpuFingerprint": gpu_fp,
        "recommendedBackend": recommended.as_str(),
        "activeBackend": active_backend.as_str(),
        "directMlSupported": cfg!(windows),
        "runtimeInstalled": runtime_installed,
        "runtimeVersion": runtime_version,
        "installedBackends": installed_backends,
        "liteModelInstalled": lite_model_installed,
        "highModelInstalled": high_model_installed,
        "packReady": runtime_installed && is_backend_installed(&packs_dir, active_backend) && is_model_installed(&packs_dir, active_backend, cfg.quality),
        "requiresCache": active_backend.requires_cache(),
        "cacheDir": cache_dir.to_string_lossy(),
        "cachedEngines": cached_engines,
        "packsDir": packs_dir.to_string_lossy(),
    })
    .to_string()
}

fn escape_py_path(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

/// Ensures `vsmlrt.py` handles both `bytes` (API 3 / dtBinary) and `str` (API 4 / dtUtf8)
/// returned by `Version()["path"]` and `DeviceProperties()["name"]`.
fn ensure_vsmlrt_str_compat(packs_dir: &Path) {
    let vsmlrt_py = active_runtime_dir(packs_dir).join("vsmlrt.py");
    let Ok(content) = fs::read_to_string(&vsmlrt_py) else {
        return;
    };
    let updated = content
        .replace(
            "return os.path.dirname(path).decode()",
            "return os.path.dirname(path.decode() if isinstance(path, bytes) else path)",
        )
        .replace(
            "device_name = core.trt.DeviceProperties(device_id)[\"name\"].decode()",
            "_dn = core.trt.DeviceProperties(device_id)[\"name\"]; device_name = _dn.decode() if isinstance(_dn, bytes) else _dn",
        );
    if updated != content {
        let _ = fs::write(&vsmlrt_py, updated);
    }
}

fn vsmlrt_backend_expr(backend: ResolvedBackend, cache_dir: &Path) -> String {
    let escaped_cache = escape_py_path(cache_dir);
    match backend {
        ResolvedBackend::Vstrt => format!(
            "Backend.TRT(fp16=True, output_format=1, num_streams=2, force_fp16=True, engine_folder=\"{escaped_cache}\")"
        ),
        ResolvedBackend::Vsncnn => unreachable!("NCNN uses the native RIFE plugin"),
        ResolvedBackend::Vsov => "Backend.OV_GPU(fp16=True, num_streams=2)".to_owned(),
        ResolvedBackend::VsortDml => "Backend.ORT_DML(fp16=True, num_streams=2)".to_owned(),
    }
}

fn vsmlrt_input_format(backend: ResolvedBackend) -> &'static str {
    if backend == ResolvedBackend::Vsov {
        "vs.RGBS"
    } else {
        "vs.RGBH"
    }
}

// The vs-mlrt ONNX converter cannot represent the batch split and GridSample
// used by these RIFE exports. Prefer the matching native NCNN graph when present.
const NCNN_PLUGIN: &str = if cfg!(windows) {
    "librife.dll"
} else {
    "librife.so"
};

#[cfg(windows)]
const NCNN_RUNTIME: &[&str] = &[
    "msvcp140.dll",
    "msvcp140_atomic_wait.dll",
    "vcomp140.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
];
#[cfg(not(windows))]
const NCNN_RUNTIME: &[&str] = &["libgomp.so.1"];

fn native_ncnn_root(backend_dir: &Path, quality: QualityTier) -> Option<PathBuf> {
    let has_graph = |root: &Path| {
        let model = root.join("models").join(ncnn_model_name(quality));
        [
            root.join(NCNN_PLUGIN),
            model.join("flownet.param"),
            model.join("flownet.bin"),
        ]
        .iter()
        .all(|p| p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
    };
    // Never mask a damaged managed pack by loading a different system plugin.
    if cfg!(windows) || backend_dir.join(NCNN_PLUGIN).exists() {
        let complete = NCNN_RUNTIME.iter().all(|file| {
            backend_dir
                .join(file)
                .metadata()
                .is_ok_and(|m| m.is_file() && m.len() > 0)
        });
        return (complete && has_graph(backend_dir)).then(|| backend_dir.to_owned());
    }
    if !backend_dir.join("libvsncnn.so").is_file() {
        return None;
    }
    let mut roots = vec![PathBuf::from("/usr/lib/vapoursynth")];
    // Arch installs VS plugins under the system Python, not the managed Python.
    if let Ok(entries) = fs::read_dir("/usr/lib") {
        let mut system_roots: Vec<_> = entries
            .flatten()
            .filter_map(|entry| {
                entry
                    .file_name()
                    .to_str()?
                    .starts_with("python3.")
                    .then(|| entry.path().join("site-packages/vapoursynth/plugins"))
            })
            .collect();
        system_roots.sort();
        roots.extend(system_roots);
    }
    roots.into_iter().find(|root| has_graph(root))
}

fn ncnn_model_name(quality: QualityTier) -> &'static str {
    match quality {
        QualityTier::Balanced => "rife-v4.22_lite_ensembleFalse",
        QualityTier::High => "rife-v4.26_ensembleFalse",
    }
}

fn native_ncnn_script(cfg: &RifeScriptConfig, root: &Path, runtime: &Path) -> String {
    // Use exactly the same plugin, graph and rate conversion in the child and mpv.
    format!(
        r#"# Nexus RIFE NCNN Vulkan
# Managed runtime: {runtime}
import math
from fractions import Fraction

_testing = "video_in" not in globals()
if _testing:
    print("STEP:python_ok")
import vapoursynth as vs
if _testing:
    print("STEP:vapoursynth_ok")
core = vs.core
# Load with the DLL directory in the dependency search path on Windows.
import os
if os.name == "nt":
    import ctypes
    _rife_dll = ctypes.WinDLL("{plugin}")
core.std.LoadPlugin("{plugin}")
if _testing:
    print("STEP:plugin_ok")
    a = core.std.BlankClip(width=256, height=128, format=vs.RGBS, length=4, fpsnum=24, fpsden=1)
    clip = a[:1] + core.std.BlankClip(a, color=[1, 1, 1])[1:]
else:
    clip = video_in

source = clip.fps
if not _testing and not source and math.isfinite(container_fps) and container_fps > 0:
    source = Fraction(container_fps).limit_denominator(1001)
if ({bypass} and clip.height > 1088) or ({target} and source >= 60):
    clip.set_output()
else:
    multi = Fraction(60, 1) / source if {target} and source else Fraction(2)
    if source and not clip.fps:
        clip = clip.std.AssumeFPS(fpsnum=source.numerator, fpsden=source.denominator)
    detect = not _testing and hasattr(core, "misc") and hasattr(core.misc, "SCDetect")
    if detect:
        clip = core.misc.SCDetect(clip, threshold={threshold})
    rgb = clip if _testing else clip.resize.Bicubic(format=vs.RGBS, matrix_in_s="709")
    out = core.rife.RIFE(rgb, model_path="{model}", gpu_thread=1, sc=detect,
                         factor_num=multi.numerator, factor_den=multi.denominator)
    if _testing:
        frame = out.get_frame(1)
        if out.fps != source * multi or frame.width != clip.width or frame.height != clip.height:
            raise RuntimeError("unexpected NCNN interpolation result")
        print("STEP:inference_ok")
        print("SELF_TEST_OK")
    else:
        out.resize.Bicubic(format=clip.format.id, matrix_s="709").set_output()
"#,
        runtime = escape_py_path(runtime),
        plugin = escape_py_path(&root.join(NCNN_PLUGIN)),
        model = escape_py_path(&root.join("models").join(ncnn_model_name(cfg.quality))),
        bypass = if cfg.bypass_above_1080p {
            "True"
        } else {
            "False"
        },
        target = if cfg.mode == "60fps" { "True" } else { "False" },
        threshold = cfg.scene_threshold,
    )
}

pub fn generate_vsmlrt_script(
    cfg: &RifeScriptConfig,
    packs_dir: &Path,
    backend: ResolvedBackend,
) -> String {
    let runtime_dir = active_runtime_dir(packs_dir);
    let backend_dir = active_backend_dir(packs_dir, backend);
    if backend == ResolvedBackend::Vsncnn {
        let root = native_ncnn_root(&backend_dir, cfg.quality).unwrap_or(backend_dir);
        return native_ncnn_script(cfg, &root, &runtime_dir);
    }
    let model_dir = active_model_dir(packs_dir, cfg.quality);
    let gpu_fp = probe_gpu_fingerprint(probe_gpu_vendor());
    let backend_ver = active_backend_version(packs_dir, backend);
    let cache_dir = backend_cache_dir_for(packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);

    let bypass_guard = if cfg.bypass_above_1080p {
        "clip.height > 1088"
    } else {
        "False"
    };
    let target_60 = if cfg.mode == "60fps" { "True" } else { "False" };
    let backend_expr = vsmlrt_backend_expr(backend, &cache_dir);
    let input_fmt = vsmlrt_input_format(backend);

    format!(
        r#"# Auto-generated by Nexus (managed vs-mlrt C++ pipeline)
import os
import sys
import vapoursynth as vs

_RUNTIME_DIR = "{runtime}"
_BACKEND_DIR = "{backend_dir}"
_MODEL_DIR = "{model_dir}"
for _p in (_RUNTIME_DIR, os.path.join(_RUNTIME_DIR, "site-packages")):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)

core = vs.core
for _plug_root in (os.path.join(_RUNTIME_DIR, "plugins"), _BACKEND_DIR):
    if os.path.isdir(_plug_root):
        for _entry in sorted(os.listdir(_plug_root)):
            if _entry.startswith(("libvs", "vs", "libmisc")) and _entry.endswith((".so", ".dll", ".dylib")):
                _plug_path = os.path.join(_plug_root, _entry)
                try:
                    core.std.LoadPlugin(_plug_path)
                except vs.Error as _err:
                    print(f"[nexus] LoadPlugin failed ({{_entry}}): {{_err}}", file=sys.stderr)

import vsmlrt
from vsmlrt import Backend, RIFE, RIFEModel

vsmlrt.models_path = _MODEL_DIR
for _trt_cand in (
    os.path.join(_BACKEND_DIR, "trtexec.exe" if os.name == "nt" else "trtexec"),
    os.path.join(_BACKEND_DIR, "vsmlrt-cuda", "trtexec.exe" if os.name == "nt" else "trtexec"),
):
    if os.path.isfile(_trt_cand):
        vsmlrt.trtexec_path = _trt_cand
        break

clip = video_in

from fractions import Fraction
import math
_source = clip.fps
if {target_60} and not _source and math.isfinite(container_fps) and container_fps > 0:
    _source = Fraction(container_fps).limit_denominator(1001)

if {bypass_guard} or ({target_60} and _source >= 60):
    clip.set_output()
else:
    _multi = 2
    if {target_60} and _source:
        _multi = Fraction(60, 1) / _source
        clip = core.std.AssumeFPS(clip, fpsnum=_source.numerator, fpsden=_source.denominator)
    _pad_w = (64 - (clip.width % 64)) % 64
    _pad_h = (64 - (clip.height % 64)) % 64
    clip_rgb = clip.resize.Bicubic(format={input_fmt}, matrix_in_s="709")
    if _pad_w or _pad_h:
        clip_rgb = core.std.AddBorders(clip_rgb, right=_pad_w, bottom=_pad_h)
    if hasattr(core, "misc"):
        clip_rgb = core.misc.SCDetect(clip_rgb, threshold={sc})
    interp = RIFE(
        clip_rgb,
        multi=_multi, video_player=True,
        model={model_enum},
        ensemble=False,
        backend={backend_expr},
        _implementation=1,
    )
    if _pad_w or _pad_h:
        interp = core.std.Crop(interp, right=_pad_w, bottom=_pad_h)
    out = interp.resize.Bicubic(format=clip.format.id, matrix_s="709")
    out.set_output()
"#,
        runtime = escape_py_path(&runtime_dir),
        backend_dir = escape_py_path(&backend_dir),
        model_dir = escape_py_path(&model_dir),
        sc = cfg.scene_threshold,
        model_enum = cfg.quality.vsmlrt_model_enum(),
    )
}

pub fn build_prewarm_vsmlrt_script(
    cfg: &RifeScriptConfig,
    packs_dir: &Path,
    backend: ResolvedBackend,
) -> String {
    if backend == ResolvedBackend::Vsncnn {
        return build_self_test_vsmlrt_script(cfg, packs_dir, backend);
    }
    let runtime_dir = active_runtime_dir(packs_dir);
    let backend_dir = active_backend_dir(packs_dir, backend);
    let model_dir = active_model_dir(packs_dir, cfg.quality);
    let gpu_fp = probe_gpu_fingerprint(probe_gpu_vendor());
    let backend_ver = active_backend_version(packs_dir, backend);
    let cache_dir = backend_cache_dir_for(packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);
    let backend_expr = vsmlrt_backend_expr(backend, &cache_dir);
    let input_fmt = vsmlrt_input_format(backend);

    format!(
        r#"import os
import sys
import vapoursynth as vs

_RUNTIME_DIR = "{runtime}"
_BACKEND_DIR = "{backend_dir}"
_MODEL_DIR = "{model_dir}"
for _p in (_RUNTIME_DIR, os.path.join(_RUNTIME_DIR, "site-packages")):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)

core = vs.core
for _plug_root in (os.path.join(_RUNTIME_DIR, "plugins"), _BACKEND_DIR):
    if os.path.isdir(_plug_root):
        for _entry in sorted(os.listdir(_plug_root)):
            if _entry.startswith(("libvs", "vs", "libmisc")) and _entry.endswith((".so", ".dll", ".dylib")):
                _plug_path = os.path.join(_plug_root, _entry)
                try:
                    core.std.LoadPlugin(_plug_path)
                except vs.Error as _err:
                    print(f"[nexus] LoadPlugin failed ({{_entry}}): {{_err}}", file=sys.stderr)

import vsmlrt
from vsmlrt import Backend, RIFE, RIFEModel

vsmlrt.models_path = _MODEL_DIR
for _trt_cand in (
    os.path.join(_BACKEND_DIR, "trtexec.exe" if os.name == "nt" else "trtexec"),
    os.path.join(_BACKEND_DIR, "vsmlrt-cuda", "trtexec.exe" if os.name == "nt" else "trtexec"),
):
    if os.path.isfile(_trt_cand):
        vsmlrt.trtexec_path = _trt_cand
        break

# Capture vs-mlrt's actual path, including cache hits and Windows short names.
if os.name == "nt" and {trt}:
    _trtexec = vsmlrt.trtexec
    def _track_engine(*args, **kwargs):
        global _engine
        _engine = _trtexec(*args, **kwargs)
        return _engine
    vsmlrt.trtexec = _track_engine

clip = core.std.BlankClip(width=1920, height=1080, format={input_fmt}, length=4, fpsnum=24000, fpsden=1001)
_pad_w = (64 - (clip.width % 64)) % 64
_pad_h = (64 - (clip.height % 64)) % 64
if _pad_w or _pad_h:
    clip = core.std.AddBorders(clip, right=_pad_w, bottom=_pad_h)
out = RIFE(
    clip,
    multi=2,
    model={model_enum},
    ensemble=False,
    backend={backend_expr},
    _implementation=1,
)
if _pad_w or _pad_h:
    out = core.std.Crop(out, right=_pad_w, bottom=_pad_h)
out.get_frame(0)
out.get_frame(1)
if os.name == "nt" and {trt}:
    if not os.path.samefile(os.path.dirname(_engine), "{cache}") or os.path.getsize(_engine) < 1024:
        raise RuntimeError("unexpected TensorRT engine path or size")
    with open(os.path.join("{cache}", "{onnx}.1920x1088_fp16_verified"), "w", encoding="utf-8") as marker:
        marker.write(os.path.basename(_engine))
print("PREWARM_OK")
"#,
        trt = if backend == ResolvedBackend::Vstrt {
            "True"
        } else {
            "False"
        },
        cache = escape_py_path(&cache_dir),
        onnx = cfg.quality.onnx_file(),
        runtime = escape_py_path(&runtime_dir),
        backend_dir = escape_py_path(&backend_dir),
        model_dir = escape_py_path(&model_dir),
        model_enum = cfg.quality.vsmlrt_model_enum(),
    )
}

fn select_backend(packs: &Path, gpu: GpuVendor, requested: InferenceBackend) -> ResolvedBackend {
    let preferred = resolve_backend(TargetOs::current(), gpu, requested);
    if requested != InferenceBackend::Auto || is_backend_installed(packs, preferred) {
        return preferred;
    }
    // DirectML works without a separate CUDA installation or an engine build.
    if cfg!(windows) {
        return ResolvedBackend::VsortDml;
    }
    // A fresh Linux install needs neither vendor SDKs nor an engine build.
    if cfg!(target_os = "linux") {
        return ResolvedBackend::Vsncnn;
    }
    preferred
        .fallback()
        .filter(|&fb| is_backend_installed(packs, fb))
        .unwrap_or(preferred)
}

fn resolve_managed_python(packs_dir: &Path) -> PathBuf {
    active_runtime_dir(packs_dir).join(if cfg!(windows) {
        "python.exe"
    } else {
        "bin/python3"
    })
}

/// Locates the private VapourSynth VSScript shared library inside a Linux managed runtime.
/// Used with `mpv 0.42+` native `VSSCRIPT_PATH` so host `libmpv` loads Nexus's private Python
/// and VapourSynth without depending on system Python.
#[cfg(any(target_os = "linux", test))]
fn resolve_managed_vsscript_so(runtime_dir: &Path) -> Option<PathBuf> {
    let lib_dir = runtime_dir.join("lib");
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = fs::read_dir(&lib_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if name_str.starts_with("python3.") && entry.path().is_dir() {
                candidates.push(entry.path().join("site-packages/vapoursynth"));
            }
        }
    }
    candidates.push(lib_dir);
    candidates.push(runtime_dir.to_path_buf());

    for dir in candidates {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut found: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                        n.starts_with("libvapoursynth-script.so") || n.starts_with("libvsscript.so")
                    })
            })
            .collect();
        found.sort();
        if let Some(first) = found.into_iter().next() {
            return Some(first);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn resolve_managed_libpython_so(runtime_dir: &Path) -> Option<PathBuf> {
    let lib_dir = runtime_dir.join("lib");
    let Ok(entries) = fs::read_dir(&lib_dir) else {
        return None;
    };
    let mut versioned_so: Vec<PathBuf> = Vec::new();
    let mut fallback_so: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("libpython3.") || name == "libpython3.so" {
            continue;
        }
        if name.contains(".so.") {
            versioned_so.push(path);
        } else if name.ends_with(".so") {
            fallback_so.push(path);
        }
    }
    versioned_so.sort();
    fallback_so.sort();
    versioned_so
        .into_iter()
        .next()
        .or_else(|| fallback_so.into_iter().next())
}

#[cfg(target_os = "linux")]
fn escape_toml_basic_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out.push('"');
    out
}

#[cfg(target_os = "linux")]
fn upsert_vapoursynth_toml_content(
    existing: &str,
    vsscript_so: &Path,
    python_exe: &Path,
    libpython_so: &Path,
) -> String {
    let key = escape_toml_basic_string(&vsscript_so.to_string_lossy());
    let entry_line = format!(
        "{key} = [{},{}]",
        escape_toml_basic_string(&python_exe.to_string_lossy()),
        escape_toml_basic_string(&libpython_so.to_string_lossy()),
    );
    let mut lines: Vec<String> = Vec::new();
    let mut replaced = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed
            .split_once('=')
            .is_some_and(|(lhs, _)| lhs.trim() == key)
        {
            if !replaced {
                lines.push(entry_line.clone());
                replaced = true;
            }
            continue;
        }
        lines.push(line.to_owned());
    }
    if !replaced {
        lines.push(entry_line);
    }
    let mut out = lines.join("\n");
    out.push('\n');
    out
}

#[cfg(target_os = "linux")]
fn ensure_vapoursynth_r75_config(packs_dir: &Path, runtime_dir: &Path, vsscript_so: &Path) {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return;
    };
    let python_exe = resolve_managed_python(packs_dir);
    let Some(libpython_so) = resolve_managed_libpython_so(runtime_dir) else {
        return;
    };
    if !python_exe.is_file() {
        return;
    }
    let canonical_so = fs::canonicalize(vsscript_so).unwrap_or_else(|_| vsscript_so.to_path_buf());
    let canonical_py = fs::canonicalize(&python_exe).unwrap_or(python_exe);
    let canonical_libpy = fs::canonicalize(&libpython_so).unwrap_or(libpython_so);

    let toml_path = home.join(".config/vapoursynth/vapoursynth.toml");
    let existing = fs::read_to_string(&toml_path).unwrap_or_default();
    let updated =
        upsert_vapoursynth_toml_content(&existing, &canonical_so, &canonical_py, &canonical_libpy);
    if updated == existing {
        return;
    }
    if let Some(parent) = toml_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Err(err) = fs::write(&toml_path, updated) {
        record(
            Event::log(
                "rife",
                "warn",
                format!(
                    "写入 VapourSynth R75 配置文件失败 ({}): {err}",
                    toml_path.display()
                ),
            )
            .with_code("rife.vs_toml_write_failed"),
        );
    }
}

#[cfg(target_os = "linux")]
fn configure_managed_vsscript_env(packs_dir: &Path) -> Option<PathBuf> {
    let runtime_dir = active_runtime_dir(packs_dir);
    let so_path = resolve_managed_vsscript_so(&runtime_dir);
    // Point mpv 0.42+ native dlopen bridge directly at Nexus's private VSScript library.
    if let Some(ref so) = so_path {
        ensure_vapoursynth_r75_config(packs_dir, &runtime_dir, so);
        unsafe {
            std::env::set_var("VSSCRIPT_PATH", so);
            std::env::set_var("PYTHONHOME", &runtime_dir);
        }
        record(
            Event::log(
                "rife",
                "info",
                format!("已设置 VSSCRIPT_PATH 指向私有运行环境: {}", so.display()),
            )
            .with_code("rife.vsscript_path_set"),
        );
    } else {
        record(
            Event::log(
                "rife",
                "warn",
                format!(
                    "私有运行环境未找到 libvapoursynth-script.so ({})，将回退默认 VSScript 解析",
                    runtime_dir.display()
                ),
            )
            .with_code("rife.vsscript_path_missing"),
        );
    }
    so_path
}

#[cfg(windows)]
fn load_managed_vsscript(packs_dir: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::System::LibraryLoader::{
        LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LoadLibraryExW,
    };
    use windows::core::PCWSTR;

    // mpv opens VSScript.dll by name. Keep the private module loaded for the
    // lifetime of the embedded interpreter without changing the process PATH.
    static LOADED: Mutex<bool> = Mutex::new(false);
    let mut loaded = LOADED.lock().map_err(|e| e.to_string())?;
    if !*loaded {
        let dll = active_runtime_dir(packs_dir).join("Lib/site-packages/vapoursynth/vsscript.dll");
        let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            LoadLibraryExW(
                PCWSTR(wide.as_ptr()),
                None,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
            )
        }
        .map_err(|e| format!("load {}: {e}", dll.display()))?;
        *loaded = true;
    }
    Ok(())
}

const PREWARM_TIMEOUT_SECS: u64 = 900;
const SELF_TEST_TIMEOUT_SECS: u64 = 30;
const WATCHDOG_POLL_INTERVAL: Duration = Duration::from_millis(50);
const STDERR_TAIL_LINES: usize = 8;

struct PrewarmState {
    result: Option<String>,
    waker: Option<Waker>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum PrewarmStage {
    #[default]
    Idle,
    Starting,
    CompilingTensorrt,
    CompilingOpenvino,
    Done,
    Failed,
}

impl PrewarmStage {
    /// Stable machine-readable identifier for frontend `t()` localization.
    fn id(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Starting => "starting",
            Self::CompilingTensorrt => "compilingTensorrt",
            Self::CompilingOpenvino => "compilingOpenvino",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }

    /// Legacy human-readable fallback kept for backwards-compatible consumers.
    fn label(self) -> &'static str {
        match self {
            Self::Idle => "",
            Self::Starting => "正在启动推理环境与加载模型…",
            Self::CompilingTensorrt => "正在编译 1080p TensorRT 引擎…",
            Self::CompilingOpenvino => "正在编译 1080p OpenVINO 计算图…",
            Self::Done => "1080p 加速缓存构建完成",
            Self::Failed => "预缓存失败",
        }
    }
}

#[derive(Debug, Clone)]
struct PrewarmProgress {
    state: String,
    backend: String,
    stage: PrewarmStage,
    started_at: Option<Instant>,
    elapsed_secs: u64,
    logs: Vec<String>,
    error: String,
}

impl Default for PrewarmProgress {
    fn default() -> Self {
        Self {
            state: "idle".to_owned(),
            backend: String::new(),
            stage: PrewarmStage::Idle,
            started_at: None,
            elapsed_secs: 0,
            logs: Vec::new(),
            error: String::new(),
        }
    }
}

static PREWARM_PROGRESS: LazyLock<Mutex<PrewarmProgress>> =
    LazyLock::new(|| Mutex::new(PrewarmProgress::default()));
static ACTIVE_PREWARM_CANCEL: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

fn push_prewarm_log(line: &str) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    record(Event::log("rife", "debug", trimmed).with_code("rife.prewarm_output"));
    if let Ok(mut guard) = PREWARM_PROGRESS.lock() {
        if guard.logs.len() >= 30 {
            guard.logs.remove(0);
        }
        guard.logs.push(trimmed.to_owned());
        if trimmed.contains("trtexec")
            || trimmed.contains("Building")
            || trimmed.contains("TensorRT")
        {
            guard.stage = PrewarmStage::CompilingTensorrt;
        } else if trimmed.contains("OpenVINO") || trimmed.contains("OV_GPU") {
            guard.stage = PrewarmStage::CompilingOpenvino;
        }
    }
}

fn prewarm_progress_json(progress: &PrewarmProgress, elapsed_secs: u64) -> String {
    json!({
        "state": progress.state,
        "backend": progress.backend,
        "stage": progress.stage.label(),
        "stageId": progress.stage.id(),
        "elapsedSecs": elapsed_secs,
        "logs": progress.logs,
        "error": progress.error,
    })
    .to_string()
}

/// Returns live pre-cache state, elapsed seconds, and recent output log lines (JSON).
pub fn get_prewarm_status_json() -> String {
    let guard = PREWARM_PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
    let elapsed_secs = if guard.state == "running" {
        guard
            .started_at
            .map(|t| t.elapsed().as_secs())
            .unwrap_or(guard.elapsed_secs)
    } else {
        guard.elapsed_secs
    };
    prewarm_progress_json(&guard, elapsed_secs)
}

struct PrewarmFuture {
    state: Arc<Mutex<PrewarmState>>,
    cancel: Option<Arc<AtomicBool>>,
}

impl Future for PrewarmFuture {
    type Output = String;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(val) = guard.result.take() {
            Poll::Ready(val)
        } else {
            guard.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

impl Drop for PrewarmFuture {
    fn drop(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.store(true, Ordering::Release);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildWaitOutcome {
    Exited(ExitStatus),
    TimedOut,
    Cancelled,
}

#[cfg(not(windows))]
fn configure_isolated_command(cmd: &mut Command) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = cmd;
}

fn terminate_and_reap_child(child: &mut Child) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        let pid = child.id();
        if pid > 0 {
            // SAFETY: isolated children are spawned as their own process-group
            // leaders, so a negative pid only reaches the interpreter and descendants.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    child.wait().map(|_| ())
}

fn wait_for_child(
    child: &mut Child,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> std::io::Result<ChildWaitOutcome> {
    loop {
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            terminate_and_reap_child(child)?;
            return Ok(ChildWaitOutcome::Cancelled);
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(ChildWaitOutcome::Exited(status)),
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_and_reap_child(child)?;
                    return Ok(ChildWaitOutcome::TimedOut);
                }
                thread::sleep(WATCHDOG_POLL_INTERVAL);
            }
            Err(err) => {
                let _ = terminate_and_reap_child(child);
                return Err(err);
            }
        }
    }
}

fn spawn_line_reader<R>(
    pipe: Option<R>,
    mut on_line: impl FnMut(String) + Send + 'static,
) -> Option<thread::JoinHandle<()>>
where
    R: Read + Send + 'static,
{
    pipe.map(|pipe| {
        thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                on_line(line);
            }
        })
    })
}

fn join_reader_before(handle: Option<thread::JoinHandle<()>>, deadline: Instant) -> bool {
    let Some(handle) = handle else {
        return true;
    };
    while !handle.is_finished() {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let _ = handle.join();
    true
}

fn push_stderr_tail(tail: &Mutex<Vec<String>>, line: &str) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Ok(mut tail) = tail.lock() {
        if tail.len() >= STDERR_TAIL_LINES {
            tail.remove(0);
        }
        tail.push(trimmed.to_owned());
    }
}

/// Pre-compiles the 1080p TensorRT engine in the isolated runtime, streaming logs live.
pub fn prewarm_rife_engine_async(args_json: String) -> impl Future<Output = String> {
    let state = Arc::new(Mutex::new(PrewarmState {
        result: None,
        waker: None,
    }));
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut active) = ACTIVE_PREWARM_CANCEL.lock()
        && let Some(previous) = active.replace(Arc::clone(&cancel))
    {
        previous.store(true, Ordering::Release);
    }
    let task_cancel = Arc::clone(&cancel);
    let worker_state = Arc::clone(&state);
    thread::spawn(move || {
        let parsed: JsonValue = serde_json::from_str(&args_json).unwrap_or(JsonValue::Null);
        let cfg = RifeScriptConfig::from_json(&parsed);
        let gpu = probe_gpu_vendor();
        let packs_dir = resolve_ai_packs_dir();
        let backend = select_backend(&packs_dir, gpu, cfg.backend);
        let gpu_fp = probe_gpu_fingerprint(gpu);
        let backend_ver = active_backend_version(&packs_dir, backend);
        let cache_dir =
            backend_cache_dir_for(&packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);
        let started = Instant::now();
        let timeout_secs = parsed
            .get("timeoutSecs")
            .and_then(JsonValue::as_u64)
            .map(|s| s.clamp(5, 3600))
            .unwrap_or(PREWARM_TIMEOUT_SECS);

        if let Ok(mut p) = PREWARM_PROGRESS.lock() {
            p.state = "running".to_owned();
            p.backend = backend.as_str().to_owned();
            p.stage = PrewarmStage::Starting;
            p.started_at = Some(started);
            p.elapsed_secs = 0;
            p.logs.clear();
            p.error.clear();
        }
        push_prewarm_log(&format!(
            "[nexus] 开始预缓存 1080p 引擎 (backend={}, model={})",
            backend.as_str(),
            cfg.quality.model_id()
        ));

        let finish_progress = |ok: bool, detail: &str| {
            let secs = started.elapsed().as_secs();
            if ok {
                record(
                    Event::log(
                        "rife",
                        "info",
                        format!(
                            "1080p 加速缓存构建完成 (backend={}, {}s)",
                            backend.as_str(),
                            secs
                        ),
                    )
                    .with_code("rife.prewarm_done"),
                );
            } else {
                record(
                    Event::log(
                        "rife",
                        "error",
                        format!(
                            "1080p 加速缓存构建失败 (backend={}, {}s)",
                            backend.as_str(),
                            secs
                        ),
                    )
                    .with_code("rife.prewarm_failed")
                    .with_error(detail),
                );
            }
            if let Ok(mut p) = PREWARM_PROGRESS.lock() {
                p.elapsed_secs = secs;
                p.started_at = None;
                if ok {
                    p.state = "done".to_owned();
                    p.stage = PrewarmStage::Done;
                    p.error.clear();
                } else {
                    p.state = "error".to_owned();
                    p.stage = PrewarmStage::Failed;
                    p.error = detail.to_owned();
                }
            }
        };

        let outcome = if task_cancel.load(Ordering::Acquire) {
            let detail = "prewarm cancelled";
            finish_progress(false, detail);
            json!({
                "ok": false,
                "backend": backend.as_str(),
                "cachedEngines": 0,
                "detail": detail,
            })
            .to_string()
        } else if !backend.requires_cache() {
            push_prewarm_log("[nexus] 当前后端无需预缓存");
            finish_progress(true, "");
            json!({
                "ok": true,
                "backend": backend.as_str(),
                "cachedEngines": 0,
                "detail": "no_cache_needed",
            })
            .to_string()
        } else if !is_runtime_installed(&packs_dir)
            || !is_backend_installed(&packs_dir, backend)
            || !is_model_installed(&packs_dir, backend, cfg.quality)
        {
            let msg = "AI 扩展包未安装，请先下载扩展包后再执行预缓存";
            push_prewarm_log(msg);
            finish_progress(false, msg);
            json!({
                "ok": false,
                "backend": backend.as_str(),
                "cachedEngines": 0,
                "detail": msg,
            })
            .to_string()
        } else if let Err(err) = fs::create_dir_all(&cache_dir) {
            let msg = format!("failed to create cache dir: {err}");
            push_prewarm_log(&msg);
            finish_progress(false, &msg);
            json!({
                "ok": false,
                "backend": backend.as_str(),
                "cachedEngines": 0,
                "detail": msg,
            })
            .to_string()
        } else {
            ensure_vsmlrt_str_compat(&packs_dir);
            let python_bin = resolve_managed_python(&packs_dir);
            let backend_dir = active_backend_dir(&packs_dir, backend);
            let script = build_prewarm_vsmlrt_script(&cfg, &packs_dir, backend);
            push_prewarm_log(&format!("[nexus] python: {}", python_bin.display()));
            push_prewarm_log(&format!("[nexus] cache_dir: {}", cache_dir.display()));

            let mut cmd = Command::new(&python_bin);
            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(target_os = "linux")]
            {
                let prev = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
                let next = if prev.is_empty() {
                    backend_dir.to_string_lossy().into_owned()
                } else {
                    format!("{}:{prev}", backend_dir.to_string_lossy())
                };
                cmd.env("LD_LIBRARY_PATH", next);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
                let prev = std::env::var("PATH").unwrap_or_default();
                cmd.env("PATH", format!("{};{prev}", backend_dir.to_string_lossy()));
            }
            match spawn_isolated_python(&mut cmd, &script) {
                Ok((mut child, job)) => {
                    let completed = Arc::new(AtomicBool::new(false));
                    let completed_bg = Arc::clone(&completed);
                    let stdout_thread = spawn_line_reader(child.stdout.take(), move |line| {
                        if line.trim() == "PREWARM_OK" {
                            completed_bg.store(true, Ordering::Release);
                        }
                        push_prewarm_log(&line);
                    });
                    let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
                    let stderr_tail_bg = Arc::clone(&stderr_tail);
                    let stderr_thread = spawn_line_reader(child.stderr.take(), move |line| {
                        push_stderr_tail(&stderr_tail_bg, &line);
                        push_prewarm_log(&line);
                    });

                    let wait_deadline = Instant::now() + Duration::from_secs(timeout_secs);
                    let wait_result =
                        wait_for_child(&mut child, wait_deadline, Some(task_cancel.as_ref()));
                    #[cfg(windows)]
                    drop(job);
                    #[cfg(not(windows))]
                    let _ = job;
                    let reader_deadline = Instant::now() + Duration::from_secs(5);
                    let stdout_joined = join_reader_before(stdout_thread, reader_deadline);
                    let stderr_joined = join_reader_before(stderr_thread, reader_deadline);
                    if !stdout_joined || !stderr_joined {
                        push_prewarm_log(
                            "[nexus] warning: prewarm output reader thread did not exit in time",
                        );
                    }
                    let completed = completed.load(Ordering::Acquire);
                    let last_err = stderr_tail
                        .lock()
                        .map(|lines| lines.last().cloned().unwrap_or_default())
                        .unwrap_or_default();

                    match wait_result {
                        Ok(ChildWaitOutcome::Exited(st)) if st.success() => {
                            let cached = count_cached_engines(&cache_dir, cfg.quality);
                            let detail = if !completed {
                                "预热进程未确认插帧成功"
                            } else if cached == 0 {
                                "未找到有效的 1080p TensorRT 引擎"
                            } else {
                                ""
                            };
                            finish_progress(detail.is_empty(), detail);
                            json!({
                                "ok": detail.is_empty(),
                                "backend": backend.as_str(),
                                "cachedEngines": cached,
                                "detail": detail,
                            })
                            .to_string()
                        }
                        Ok(ChildWaitOutcome::Exited(st)) => {
                            let detail = if last_err.is_empty() {
                                format!("prewarm exited with status {st}")
                            } else {
                                last_err
                            };
                            finish_progress(false, &detail);
                            json!({
                                "ok": false,
                                "backend": backend.as_str(),
                                "cachedEngines": count_cached_engines(&cache_dir, cfg.quality),
                                "detail": detail,
                            })
                            .to_string()
                        }
                        Ok(ChildWaitOutcome::TimedOut) => {
                            let detail = if last_err.is_empty() {
                                format!("prewarm subprocess timed out after {timeout_secs}s")
                            } else {
                                format!(
                                    "prewarm subprocess timed out after {timeout_secs}s: {last_err}"
                                )
                            };
                            push_prewarm_log(&detail);
                            finish_progress(false, &detail);
                            json!({
                                "ok": false,
                                "backend": backend.as_str(),
                                "cachedEngines": count_cached_engines(&cache_dir, cfg.quality),
                                "detail": detail,
                            })
                            .to_string()
                        }
                        Ok(ChildWaitOutcome::Cancelled) => {
                            let detail = "prewarm cancelled";
                            push_prewarm_log(detail);
                            finish_progress(false, detail);
                            json!({
                                "ok": false,
                                "backend": backend.as_str(),
                                "cachedEngines": 0,
                                "detail": detail,
                            })
                            .to_string()
                        }
                        Err(err) => {
                            let detail = if last_err.is_empty() {
                                format!("wait failed: {err}")
                            } else {
                                format!("wait failed: {err}: {last_err}")
                            };
                            push_prewarm_log(&detail);
                            finish_progress(false, &detail);
                            json!({
                                "ok": false,
                                "backend": backend.as_str(),
                                "cachedEngines": 0,
                                "detail": detail,
                            })
                            .to_string()
                        }
                    }
                }
                Err(err) => {
                    let detail = format!("启动解释器失败 ({}): {err}", python_bin.display());
                    push_prewarm_log(&detail);
                    finish_progress(false, &detail);
                    json!({
                        "ok": false,
                        "backend": backend.as_str(),
                        "cachedEngines": 0,
                        "detail": detail,
                    })
                    .to_string()
                }
            }
        };

        if let Ok(mut active) = ACTIVE_PREWARM_CANCEL.lock()
            && active
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &task_cancel))
        {
            *active = None;
        }
        let mut guard = worker_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(outcome);
        if let Some(waker) = guard.waker.take() {
            waker.wake();
        }
    });
    PrewarmFuture {
        state,
        cancel: Some(cancel),
    }
}

/// Maps raw VapourSynth / Python / inference backend errors into stable error codes and
/// user-facing Chinese recovery messages while preserving raw traces in diagnostics logs.
pub fn translate_rife_error(raw: &str) -> (&'static str, &'static str) {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("no module named 'vapoursynth'")
        || lower.contains("no module named 'vsmlrt'")
        || lower.contains("modulenotfounderror")
        || lower.contains("missing runtime")
    {
        (
            "runtime_incomplete",
            "AI 补帧运行组件不完整，部分文件缺失，点击「修复扩展包」后即可继续使用。",
        )
    } else if lower.contains("timeout") || lower.contains("timed out") {
        (
            "self_test_timeout",
            "AI 补帧自检超时，显卡驱动或引擎初始化无响应，请稍后重试或切换推理后端。",
        )
    } else if lower.contains("out of memory")
        || lower.contains("oom")
        || lower.contains("cudaerrormemoryallocation")
        || lower.contains("allocation failed")
    {
        (
            "out_of_memory",
            "显存不足，建议切换为「均衡」补帧质量并开启「4K 自动旁路」。",
        )
    } else if lower.contains("no supported devices") || lower.contains("m_device_map.empty") {
        (
            "openvino_gpu_missing",
            "OpenVINO 未发现可用设备，请检查 Intel GPU 和 OpenCL 驱动。",
        )
    } else if lower.contains("cuda")
        || lower.contains("tensorrt")
        || lower.contains("nvinfer")
        || lower.contains("trtexec")
        || lower.contains("insufficient driver")
    {
        (
            "driver_incompatible",
            "显卡驱动或 TensorRT 后端不兼容，建议更新显卡驱动或切换其他推理后端。",
        )
    } else if lower.contains("vulkan") || lower.contains("vkcreate") || lower.contains("ncnn") {
        (
            "vulkan_unavailable",
            "Vulkan 推理初始化失败，请确认显卡驱动支持 Vulkan 或切换其他推理后端。",
        )
    } else if lower.contains("signal") || lower.contains("sigsegv") || lower.contains("crashed") {
        (
            "subprocess_crashed",
            "推理后端在隔离自检中异常崩溃，已保护播放器免受影响，建议切换推理后端。",
        )
    } else {
        (
            "self_test_failed",
            "AI 补帧自检未通过，请查看诊断日志或尝试修复扩展包。",
        )
    }
}

// The generated script identifies the runtime, backend and model slots. Never
// load an unverified NCNN plugin into libmpv: unsupported graphs can abort it.
static VERIFIED_NCNN: Mutex<Option<String>> = Mutex::new(None);

pub fn build_self_test_vsmlrt_script(
    cfg: &RifeScriptConfig,
    packs_dir: &Path,
    backend: ResolvedBackend,
) -> String {
    let runtime_dir = active_runtime_dir(packs_dir);
    let backend_dir = active_backend_dir(packs_dir, backend);
    if backend == ResolvedBackend::Vsncnn {
        let root = native_ncnn_root(&backend_dir, cfg.quality).unwrap_or(backend_dir);
        return native_ncnn_script(cfg, &root, &runtime_dir);
    }
    let model_dir = active_model_dir(packs_dir, cfg.quality);
    let gpu_fp = probe_gpu_fingerprint(probe_gpu_vendor());
    let backend_ver = active_backend_version(packs_dir, backend);
    let cache_dir = backend_cache_dir_for(packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);
    let backend_expr = vsmlrt_backend_expr(backend, &cache_dir);
    let input_fmt = vsmlrt_input_format(backend);

    format!(
        r#"import os
import sys
print("STEP:python_ok", flush=True)

_RUNTIME_DIR = "{runtime}"
_BACKEND_DIR = "{backend_dir}"
_MODEL_DIR = "{model_dir}"
for _p in (_RUNTIME_DIR, os.path.join(_RUNTIME_DIR, "site-packages")):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)

import vapoursynth as vs
core = vs.core
print("STEP:vapoursynth_ok", flush=True)

loaded_any = False
for _plug_root in (os.path.join(_RUNTIME_DIR, "plugins"), _BACKEND_DIR):
    if os.path.isdir(_plug_root):
        for _entry in sorted(os.listdir(_plug_root)):
            if _entry.startswith(("libvs", "vs", "libmisc")) and _entry.endswith((".so", ".dll", ".dylib")):
                _plug_path = os.path.join(_plug_root, _entry)
                core.std.LoadPlugin(_plug_path)
                loaded_any = True

import vsmlrt
from vsmlrt import Backend, RIFE, RIFEModel

if not loaded_any:
    raise RuntimeError("no vs-mlrt backend plugin found in " + _BACKEND_DIR)
print("STEP:plugin_ok", flush=True)

vsmlrt.models_path = _MODEL_DIR
for _trt_cand in (
    os.path.join(_BACKEND_DIR, "trtexec.exe" if os.name == "nt" else "trtexec"),
    os.path.join(_BACKEND_DIR, "vsmlrt-cuda", "trtexec.exe" if os.name == "nt" else "trtexec"),
):
    if os.path.isfile(_trt_cand):
        vsmlrt.trtexec_path = _trt_cand
        break

clip = core.std.BlankClip(width=256, height=128, format={input_fmt}, length=4, fpsnum=24000, fpsden=1001)
out = RIFE(
    clip,
    multi=2,
    model={model_enum},
    ensemble=False,
    backend={backend_expr},
    _implementation=1,
)
_f0 = out.get_frame(0)
_f1 = out.get_frame(1)
if out.num_frames < 8 or _f0.width != 256 or _f1.height != 128:
    raise RuntimeError(f"unexpected interpolated output: frames={{out.num_frames}} size={{_f0.width}}x{{_f1.height}}")
print("STEP:inference_ok", flush=True)
print("SELF_TEST_OK", flush=True)
"#,
        runtime = escape_py_path(&runtime_dir),
        backend_dir = escape_py_path(&backend_dir),
        model_dir = escape_py_path(&model_dir),
        model_enum = cfg.quality.vsmlrt_model_enum(),
    )
}

// Deliver the script only after job assignment so even an immediately spawned
// trtexec inherits the job. Closing it also releases inherited output pipes.
#[cfg(windows)]
fn spawn_isolated_python(
    cmd: &mut Command,
    script: &str,
) -> std::io::Result<(std::process::Child, std::os::windows::io::OwnedHandle)> {
    use std::io::Write;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    // SAFETY: the job is newly created, owned here and remains live through wait.
    let job = unsafe { OwnedHandle::from_raw_handle(CreateJobObjectW(None, None)?.0) };
    let handle = HANDLE(job.as_raw_handle());
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as _,
            std::mem::size_of_val(&limits) as u32,
        )?;
    }
    let mut child = cmd
        .args([
            "-I",
            "-u",
            "-c",
            "import sys; exec(sys.stdin.buffer.read())",
        ])
        .stdin(Stdio::piped())
        .spawn()?;
    let assigned = unsafe { AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle())) };
    if let Err(err) = assigned.map_err(std::io::Error::from).and_then(|_| {
        child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("missing self-test stdin"))?
            .write_all(script.as_bytes())
    }) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }
    Ok((child, job))
}

#[cfg(not(windows))]
fn spawn_isolated_python(
    cmd: &mut Command,
    script: &str,
) -> std::io::Result<(std::process::Child, ())> {
    configure_isolated_command(cmd);
    cmd.args(["-I", "-u", "-c", script])
        .spawn()
        .map(|child| (child, ()))
}

/// Runs a real RIFE inference self-test inside an isolated managed Python subprocess with a
/// backend-specific watchdog timeout so driver/plugin crashes never take down the Nexus player process.
pub fn run_ai_self_test_async(args_json: String) -> impl Future<Output = String> {
    let state = Arc::new(Mutex::new(PrewarmState {
        result: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    thread::spawn(move || {
        let parsed: JsonValue = serde_json::from_str(&args_json).unwrap_or(JsonValue::Null);
        let cfg = RifeScriptConfig::from_json(&parsed);
        let gpu = probe_gpu_vendor();
        let packs_dir = resolve_ai_packs_dir();
        let backend = select_backend(&packs_dir, gpu, cfg.backend);
        let timeout_secs = parsed
            .get("timeoutSecs")
            .and_then(JsonValue::as_u64)
            .map(|s| s.clamp(5, 180))
            .unwrap_or(if backend.requires_cache() {
                180 // trtexec may build the self-test shape on first use.
            } else {
                SELF_TEST_TIMEOUT_SECS
            });
        let gpu_fp = probe_gpu_fingerprint(gpu);
        let backend_ver = active_backend_version(&packs_dir, backend);
        let cache_dir =
            backend_cache_dir_for(&packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);
        let started = Instant::now();

        let make_err = |code: &str, user_msg: &str, raw: &str, steps: &[String]| {
            record(
                Event::log(
                    "rife",
                    "error",
                    format!(
                        "AI 补帧隔离自检失败 (backend={}, code={code}, {}ms)",
                        backend.as_str(),
                        started.elapsed().as_millis()
                    ),
                )
                .with_code("rife.self_test_failed")
                .with_error(raw),
            );
            json!({
                "ok": false,
                "backend": backend.as_str(),
                "gpuFingerprint": gpu_fp,
                "steps": steps,
                "errorCode": code,
                "userMessage": user_msg,
                "rawDetail": raw,
                "elapsedMs": started.elapsed().as_millis() as u64,
            })
            .to_string()
        };

        let outcome = if !is_runtime_installed(&packs_dir)
            || !is_backend_installed(&packs_dir, backend)
            || !is_model_installed(&packs_dir, backend, cfg.quality)
        {
            let raw = "missing runtime, backend, or model pack";
            let (code, msg) = translate_rife_error(raw);
            make_err(code, msg, raw, &[])
        } else {
            if backend.requires_cache() {
                let _ = fs::create_dir_all(&cache_dir);
            }
            ensure_vsmlrt_str_compat(&packs_dir);
            let python_bin = resolve_managed_python(&packs_dir);
            let backend_dir = active_backend_dir(&packs_dir, backend);
            let script = build_self_test_vsmlrt_script(&cfg, &packs_dir, backend);
            if backend == ResolvedBackend::Vsncnn {
                *VERIFIED_NCNN.lock().unwrap_or_else(|e| e.into_inner()) = None;
            }

            let mut cmd = Command::new(&python_bin);
            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(target_os = "linux")]
            {
                let prev = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
                let next = if prev.is_empty() {
                    backend_dir.to_string_lossy().into_owned()
                } else {
                    format!("{}:{prev}", backend_dir.to_string_lossy())
                };
                cmd.env("LD_LIBRARY_PATH", next);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
                let prev = std::env::var("PATH").unwrap_or_default();
                cmd.env("PATH", format!("{};{prev}", backend_dir.to_string_lossy()));
            }

            match spawn_isolated_python(&mut cmd, &script) {
                Ok((mut child, job)) => {
                    let stdout_lines = Arc::new(Mutex::new(Vec::<String>::new()));
                    let stderr_lines = Arc::new(Mutex::new(Vec::<String>::new()));
                    let out_bg = Arc::clone(&stdout_lines);
                    let err_bg = Arc::clone(&stderr_lines);

                    let t_out = spawn_line_reader(child.stdout.take(), move |line| {
                        if let Ok(mut buf) = out_bg.lock() {
                            buf.push(line);
                        }
                    });
                    let t_err = spawn_line_reader(child.stderr.take(), move |line| {
                        if let Ok(mut buf) = err_bg.lock() {
                            buf.push(line);
                        }
                    });

                    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
                    let wait_result = wait_for_child(&mut child, deadline, None);
                    #[cfg(windows)]
                    drop(job);
                    #[cfg(not(windows))]
                    let _ = job;
                    let reader_deadline = Instant::now() + Duration::from_secs(5);
                    let _ = join_reader_before(t_out, reader_deadline);
                    let _ = join_reader_before(t_err, reader_deadline);

                    let out_vec = stdout_lines.lock().map(|g| g.clone()).unwrap_or_default();
                    let err_vec = stderr_lines.lock().map(|g| g.clone()).unwrap_or_default();
                    let steps: Vec<String> = out_vec
                        .iter()
                        .filter_map(|l| l.strip_prefix("STEP:").map(|s| s.trim().to_owned()))
                        .collect();
                    let saw_ok = out_vec.iter().any(|l| l.trim() == "SELF_TEST_OK");

                    match wait_result {
                        Ok(ChildWaitOutcome::TimedOut) => {
                            let raw =
                                format!("self-test subprocess timed out after {timeout_secs}s");
                            let (code, msg) = translate_rife_error(&raw);
                            make_err(code, msg, &raw, &steps)
                        }
                        Ok(ChildWaitOutcome::Cancelled) => {
                            let raw = "self-test subprocess cancelled";
                            let (code, msg) = translate_rife_error(raw);
                            make_err(code, msg, raw, &steps)
                        }
                        Ok(ChildWaitOutcome::Exited(st)) if st.success() && saw_ok => {
                            if backend == ResolvedBackend::Vsncnn {
                                *VERIFIED_NCNN.lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(script);
                            }
                            record(
                                Event::log(
                                    "rife",
                                    "info",
                                    format!(
                                        "AI 补帧隔离自检通过 (backend={}, {}ms)",
                                        backend.as_str(),
                                        started.elapsed().as_millis()
                                    ),
                                )
                                .with_code("rife.self_test_ok"),
                            );
                            json!({
                                "ok": true,
                                "backend": backend.as_str(),
                                "gpuFingerprint": gpu_fp,
                                "steps": steps,
                                "errorCode": "",
                                "userMessage": "",
                                "rawDetail": "",
                                "elapsedMs": started.elapsed().as_millis() as u64,
                            })
                            .to_string()
                        }
                        Ok(ChildWaitOutcome::Exited(st)) => {
                            let raw = if st.code().is_none() {
                                format!("subprocess crashed by signal ({st})")
                            } else if err_vec.is_empty() {
                                format!("self-test exited with status {st}")
                            } else {
                                err_vec
                                    .iter()
                                    .rev()
                                    .take(8)
                                    .cloned()
                                    .collect::<Vec<_>>()
                                    .into_iter()
                                    .rev()
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            };
                            let (code, msg) = translate_rife_error(&raw);
                            make_err(code, msg, &raw, &steps)
                        }
                        Err(err) => {
                            let raw = format!("wait self-test subprocess failed: {err}");
                            let (code, msg) = translate_rife_error(&raw);
                            make_err(code, msg, &raw, &steps)
                        }
                    }
                }
                Err(err) => {
                    let raw = format!("failed to spawn {}: {err}", python_bin.display());
                    let (code, msg) = translate_rife_error(&raw);
                    make_err(code, msg, &raw, &[])
                }
            }
        };

        let mut guard = worker_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(outcome);
        if let Some(waker) = guard.waker.take() {
            waker.wake();
        }
    });
    PrewarmFuture {
        state,
        cancel: None,
    }
}

pub fn is_copy_back_hwdec(hwdec: &str) -> bool {
    let trimmed = hwdec.trim();
    trimmed == "no" || trimmed.ends_with("-copy") || trimmed == "auto-copy"
}

unsafe fn restore_native_smooth_props(handle: *mut mpv_handle) {
    if let Ok(mut saved) = SAVED_STATE.lock() {
        if let Some(prev) = saved.video_sync.take() {
            let _ = unsafe { mpv::set_property_str(handle, "video-sync", &prev) };
        }
        if let Some(prev) = saved.interpolation.take() {
            let _ = unsafe { mpv::set_property_str(handle, "interpolation", &prev) };
        }
        if let Some(prev) = saved.tscale.take() {
            let _ = unsafe { mpv::set_property_str(handle, "tscale", &prev) };
        }
    }
}

unsafe fn restore_hwdec_prop(handle: *mut mpv_handle) {
    if let Ok(mut saved) = SAVED_STATE.lock()
        && let Some(prev_hwdec) = saved.hwdec.take()
    {
        let _ = unsafe { mpv::set_property_str(handle, "hwdec", &prev_hwdec) };
    }
}

/// Applies `Off`, `NativeSmooth`, or `Ai` interpolation on `handle`, cleanly restoring
/// previous `hwdec` and `interpolation`/`video-sync`/`tscale` properties when switching tiers.
pub unsafe fn apply_rife_command(
    handle: *mut mpv_handle,
    args: &JsonValue,
) -> Result<bool, String> {
    let cfg = RifeScriptConfig::from_json(args);

    match cfg.tier {
        InterpolationTier::Off => {
            let _ = unsafe { mpv::run_command(handle, &["vf", "remove", "@nexus_rife"]) };
            unsafe {
                restore_hwdec_prop(handle);
                restore_native_smooth_props(handle);
            }
            Ok(false)
        }
        InterpolationTier::NativeSmooth => {
            let _ = unsafe { mpv::run_command(handle, &["vf", "remove", "@nexus_rife"]) };
            unsafe { restore_hwdec_prop(handle) };

            if let Ok(mut saved) = SAVED_STATE.lock() {
                if saved.video_sync.is_none() {
                    saved.video_sync = unsafe { mpv::get_property_str(handle, "video-sync") }
                        .or_else(|| Some("audio".to_owned()));
                }
                if saved.interpolation.is_none() {
                    saved.interpolation = unsafe { mpv::get_property_str(handle, "interpolation") }
                        .or_else(|| Some("no".to_owned()));
                }
                if saved.tscale.is_none() {
                    saved.tscale = unsafe { mpv::get_property_str(handle, "tscale") }
                        .or_else(|| Some("mitchell".to_owned()));
                }
            }
            let _ = unsafe { mpv::set_property_str(handle, "video-sync", "display-resample") };
            let _ = unsafe { mpv::set_property_str(handle, "interpolation", "yes") };
            let _ = unsafe { mpv::set_property_str(handle, "tscale", "oversample") };
            Ok(true)
        }
        InterpolationTier::Ai => {
            unsafe { restore_native_smooth_props(handle) };

            let packs_dir = resolve_ai_packs_dir();
            let gpu = probe_gpu_vendor();
            let backend = select_backend(&packs_dir, gpu, cfg.backend);
            if !is_runtime_installed(&packs_dir)
                || !is_backend_installed(&packs_dir, backend)
                || !is_model_installed(&packs_dir, backend, cfg.quality)
            {
                return Err("AI 扩展包不完整，请在补帧设置中重新下载".to_owned());
            }
            if backend == ResolvedBackend::Vsncnn {
                let expected = build_self_test_vsmlrt_script(&cfg, &packs_dir, backend);
                if VERIFIED_NCNN
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    != Some(&expected)
                {
                    return Err("NCNN 模型尚未通过隔离推理自检".to_owned());
                }
            }
            #[cfg(windows)]
            load_managed_vsscript(&packs_dir)?;
            #[cfg(target_os = "linux")]
            let _ = configure_managed_vsscript_env(&packs_dir);

            let gpu_fp = probe_gpu_fingerprint(gpu);
            let backend_ver = active_backend_version(&packs_dir, backend);
            let cache_dir =
                backend_cache_dir_for(&packs_dir, &gpu_fp, backend, &backend_ver, cfg.quality);
            if backend.requires_cache() {
                fs::create_dir_all(&cache_dir)
                    .map_err(|e| format!("create cache dir failed: {e}"))?;
            } else {
                fs::create_dir_all(&packs_dir)
                    .map_err(|e| format!("create ai packs dir failed: {e}"))?;
            }

            ensure_vsmlrt_str_compat(&packs_dir);
            let script_path = packs_dir.join("nexus_ai_interp.vpy");
            fs::write(
                &script_path,
                generate_vsmlrt_script(&cfg, &packs_dir, backend),
            )
            .map_err(|e| format!("write vs-mlrt script failed: {e}"))?;

            // Coordinate hwdec -> auto-copy while AI filter is active so frames can enter VapourSynth
            if let Some(current_hwdec) = unsafe { mpv::get_property_str(handle, "hwdec") }
                && !is_copy_back_hwdec(&current_hwdec)
            {
                if let Ok(mut saved) = SAVED_STATE.lock()
                    && saved.hwdec.is_none()
                {
                    saved.hwdec = Some(current_hwdec);
                }
                let _ = unsafe { mpv::set_property_str(handle, "hwdec", "auto-copy") };
            }

            let path = script_path.to_string_lossy();
            let filter_spec = format!(
                "@nexus_rife:vapoursynth=file=%{}%{}:buffered-frames=4:concurrent-frames=4",
                path.len(),
                path
            );
            let _ = unsafe { mpv::run_command(handle, &["vf", "remove", "@nexus_rife"]) };
            unsafe { mpv::run_command(handle, &["vf", "add", &filter_spec]) }?;
            record(
                Event::log(
                    "rife",
                    "info",
                    format!(
                        "已启用 AI 补帧 (backend={}, model={}, mode={})",
                        backend.as_str(),
                        cfg.quality.model_id(),
                        cfg.mode
                    ),
                )
                .with_code("rife.apply_ai"),
            );
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prewarm_progress_exposes_stage_identifier_and_legacy_label() {
        let progress = PrewarmProgress {
            state: "running".to_owned(),
            backend: "vstrt".to_owned(),
            stage: PrewarmStage::CompilingTensorrt,
            started_at: None,
            elapsed_secs: 12,
            logs: vec!["Building engine".to_owned()],
            error: String::new(),
        };
        let parsed: JsonValue =
            serde_json::from_str(&prewarm_progress_json(&progress, 12)).expect("valid json");
        assert_eq!(parsed["stageId"], "compilingTensorrt");
        assert_eq!(parsed["stage"], "正在编译 1080p TensorRT 引擎…");
        assert_eq!(parsed["elapsedSecs"], 12);
        assert_eq!(parsed["logs"][0], "Building engine");

        let idle: JsonValue =
            serde_json::from_str(&prewarm_progress_json(&PrewarmProgress::default(), 0))
                .expect("valid json");
        assert_eq!(idle["stageId"], "idle");
        assert_eq!(idle["stage"], "");
        assert_eq!(PrewarmStage::Starting.id(), "starting");
        assert_eq!(PrewarmStage::CompilingOpenvino.id(), "compilingOpenvino");
        assert_eq!(PrewarmStage::Done.id(), "done");
        assert_eq!(PrewarmStage::Failed.id(), "failed");
    }

    #[cfg(unix)]
    #[test]
    fn watched_prewarm_subprocess_times_out_reaps_readers_and_can_restart() {
        use std::process::{Command, Stdio};
        use std::sync::atomic::{AtomicBool, Ordering};

        let spawn_silent_block = || {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "exec sleep 30"])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_isolated_command(&mut cmd);
            cmd.spawn().expect("spawn silent child")
        };

        // Controlled blocking stand-in: no output, never exits by itself.
        let mut child = spawn_silent_block();
        let out_pipe = spawn_line_reader(child.stdout.take(), |_| {});
        let err_pipe = spawn_line_reader(child.stderr.take(), |_| {});
        let started = Instant::now();
        let outcome = wait_for_child(
            &mut child,
            Instant::now() + Duration::from_millis(150),
            None,
        )
        .expect("wait timed out child");
        assert!(matches!(outcome, ChildWaitOutcome::TimedOut));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(join_reader_before(
            out_pipe,
            Instant::now() + Duration::from_secs(2)
        ));
        assert!(join_reader_before(
            err_pipe,
            Instant::now() + Duration::from_secs(2)
        ));
        assert!(child.try_wait().expect("try_wait after reap").is_some());

        // Cancellation follows the same reaping path.
        let mut cancel_child = spawn_silent_block();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_signal = Arc::clone(&cancel);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            cancel_signal.store(true, Ordering::Release);
        });
        let cancel_started = Instant::now();
        let cancelled = wait_for_child(
            &mut cancel_child,
            Instant::now() + Duration::from_secs(5),
            Some(cancel.as_ref()),
        )
        .expect("wait cancelled child");
        assert!(matches!(cancelled, ChildWaitOutcome::Cancelled));
        assert!(cancel_started.elapsed() < Duration::from_secs(2));
        assert!(
            cancel_child
                .try_wait()
                .expect("try_wait cancelled child")
                .is_some()
        );

        // A second run after timeout/cancel works and preserves stderr diagnostics.
        let mut cmd = Command::new("sh");
        cmd.args([
            "-c",
            "printf 'PREWARM_OK\\n'; printf 'last diagnostic\\n' >&2",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        configure_isolated_command(&mut cmd);
        let mut restarted = cmd.spawn().expect("spawn restarted child");
        let stdout_lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
        let out_bg = Arc::clone(&stdout_lines);
        let err_bg = Arc::clone(&stderr_tail);
        let out_pipe = spawn_line_reader(restarted.stdout.take(), move |line| {
            out_bg.lock().expect("stdout lock").push(line);
        });
        let err_pipe = spawn_line_reader(restarted.stderr.take(), move |line| {
            push_stderr_tail(&err_bg, &line);
        });
        let outcome = wait_for_child(
            &mut restarted,
            Instant::now() + Duration::from_secs(5),
            None,
        )
        .expect("wait restarted child");
        assert!(matches!(outcome, ChildWaitOutcome::Exited(st) if st.success()));
        assert!(join_reader_before(
            out_pipe,
            Instant::now() + Duration::from_secs(2)
        ));
        assert!(join_reader_before(
            err_pipe,
            Instant::now() + Duration::from_secs(2)
        ));
        assert_eq!(
            stdout_lines.lock().expect("stdout lock").as_slice(),
            ["PREWARM_OK"]
        );
        assert_eq!(
            stderr_tail.lock().expect("stderr lock").as_slice(),
            ["last diagnostic"]
        );
    }

    #[test]
    fn missing_runtime_never_selects_system_python() {
        let root = Path::new("missing-packs");
        assert!(resolve_managed_python(root).starts_with(root.join("runtime")));
        assert!(!is_runtime_installed(root));
    }

    #[cfg(windows)]
    #[test]
    fn auto_uses_directml_without_complete_tensorrt() {
        let root = Path::new("missing-packs");
        assert_eq!(
            select_backend(root, GpuVendor::Nvidia, InferenceBackend::Auto),
            ResolvedBackend::VsortDml
        );
        assert_eq!(
            select_backend(root, GpuVendor::Nvidia, InferenceBackend::Vstrt),
            ResolvedBackend::Vstrt
        );
    }

    #[cfg(windows)]
    fn wait_for_probe(probe: impl Future<Output = String>) -> JsonValue {
        let mut probe = std::pin::pin!(probe);
        let mut cx = Context::from_waker(Waker::noop());
        loop {
            if let Poll::Ready(result) = probe.as_mut().poll(&mut cx) {
                return serde_json::from_str(&result).unwrap();
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires installed Windows packs, defaults to DirectML and balanced"]
    fn managed_playback() {
        // Run each configuration in its own process to isolate GPU plugin state.
        let mut args: JsonValue = std::env::var("NEXUS_RIFE_TEST_ARGS")
            .map(|raw| serde_json::from_str(&raw).unwrap())
            .unwrap_or_else(|_| json!({"backend":"vsort-dml"}));
        args["tier"] = json!("ai");
        let target = if args["mode"] == "60fps" { 60. } else { 48. };
        let result = wait_for_probe(run_ai_self_test_async(args.to_string()));
        assert_eq!(result["ok"], true, "{result}");
        eprintln!("self-test {result}");
        if result["backend"] == "vstrt" {
            let warm = wait_for_probe(prewarm_rife_engine_async(args.to_string()));
            assert_eq!(warm["ok"], true, "{warm}");
            eprintln!("prewarm {warm}");
        }
        unsafe {
            let h = mpv::mpv_create();
            assert!(!h.is_null());
            for (key, val) in [("config", "no"), ("vo", "null"), ("ao", "null")] {
                mpv::set_option_str(h, key, val).unwrap();
            }
            assert!(mpv::mpv_initialize(h) >= 0);
            assert!(apply_rife_command(h, &args).unwrap());
            mpv::run_command(
                h,
                &[
                    "loadfile",
                    "av://lavfi:testsrc2=size=320x192:rate=24:duration=5",
                ],
            )
            .unwrap();
            let start = Instant::now();
            let mut fps = 0.;
            while start.elapsed().as_secs() < 60 {
                mpv::mpv_wait_event(h, 0.05);
                fps = mpv::get_property_str(h, "estimated-vf-fps")
                    .and_then(|v| v.parse::<f64>().ok())
                    .unwrap_or_default();
                if fps > target - 1. {
                    break;
                }
            }
            mpv::mpv_terminate_destroy(h);
            eprintln!("output fps={fps}");
            assert!((fps - target).abs() < 1., "fps={fps}");
        }
    }

    #[test]
    fn resolves_all_four_v1_backends_by_os_and_gpu() {
        assert_eq!(
            resolve_backend(TargetOs::Linux, GpuVendor::Nvidia, InferenceBackend::Auto),
            ResolvedBackend::Vstrt
        );
        assert_eq!(
            resolve_backend(TargetOs::Windows, GpuVendor::Nvidia, InferenceBackend::Auto),
            ResolvedBackend::Vstrt
        );
        assert_eq!(
            resolve_backend(TargetOs::Linux, GpuVendor::Amd, InferenceBackend::Auto),
            ResolvedBackend::Vsncnn
        );
        assert_eq!(
            resolve_backend(TargetOs::Windows, GpuVendor::Amd, InferenceBackend::Auto),
            ResolvedBackend::VsortDml
        );
        assert_eq!(
            resolve_backend(TargetOs::Linux, GpuVendor::Intel, InferenceBackend::Auto),
            ResolvedBackend::Vsov
        );
        assert_eq!(
            resolve_backend(TargetOs::Windows, GpuVendor::Intel, InferenceBackend::Auto),
            ResolvedBackend::Vsov
        );
        assert_eq!(
            resolve_backend(TargetOs::Linux, GpuVendor::Unknown, InferenceBackend::Auto),
            ResolvedBackend::Vsncnn
        );
        // Explicit override always wins
        assert_eq!(
            resolve_backend(TargetOs::Linux, GpuVendor::Nvidia, InferenceBackend::Vsncnn),
            ResolvedBackend::Vsncnn
        );
    }

    #[test]
    fn identifies_cache_requiring_backends_accurately() {
        assert!(ResolvedBackend::Vstrt.requires_cache());
        assert!(!ResolvedBackend::Vsov.requires_cache());
        assert!(!ResolvedBackend::Vsncnn.requires_cache());
        assert!(!ResolvedBackend::VsortDml.requires_cache());
    }

    #[test]
    fn native_ncnn_self_test_and_playback_use_the_same_graph() {
        let packs = std::env::temp_dir().join(format!("nexus-ncnn-{}", std::process::id()));
        let backend = ResolvedBackend::Vsncnn;
        let root = active_backend_dir(&packs, backend);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("vsncnn.dll"), b"legacy").unwrap();
        assert!(!is_backend_installed(&packs, backend));
        for (quality, name) in [
            (QualityTier::Balanced, "rife-v4.22_lite_ensembleFalse"),
            (QualityTier::High, "rife-v4.26_ensembleFalse"),
        ] {
            let model = root.join("models").join(name);
            fs::create_dir_all(&model).unwrap();
            fs::write(root.join(NCNN_PLUGIN), b"plugin").unwrap();
            for dll in NCNN_RUNTIME {
                fs::write(root.join(dll), b"runtime").unwrap();
            }
            fs::write(model.join("flownet.param"), b"param").unwrap();
            fs::write(model.join("flownet.bin"), b"weights").unwrap();
            assert!(is_model_installed(&packs, backend, quality));
            fs::write(root.join(NCNN_RUNTIME[0]), []).unwrap();
            assert!(!is_model_installed(&packs, backend, quality));
            fs::write(root.join(NCNN_RUNTIME[0]), b"runtime").unwrap();
            assert!(!is_model_installed(&packs, ResolvedBackend::Vstrt, quality));
            let cfg = RifeScriptConfig {
                tier: InterpolationTier::Ai,
                mode: "60fps".into(),
                quality,
                backend: InferenceBackend::Auto,
                scene_threshold: "0.15".into(),
                bypass_above_1080p: true,
            };
            let script = generate_vsmlrt_script(&cfg, &packs, backend);
            assert_eq!(script, build_self_test_vsmlrt_script(&cfg, &packs, backend));
            assert!(script.contains("core.rife.RIFE("));
            assert!(script.contains(&escape_py_path(&model)));
            assert!(!script.contains("import vsmlrt"));
            fs::write(model.join("flownet.bin"), []).unwrap();
            assert!(!is_model_installed(&packs, backend, quality));
        }
        fs::remove_dir_all(packs).unwrap();
    }

    #[test]
    fn generates_vsmlrt_scripts_for_onnx_backends() {
        let packs_dir = Path::new("/tmp/nexus-ai-packs");
        let cfg = RifeScriptConfig {
            tier: InterpolationTier::Ai,
            mode: "2x".into(),
            quality: QualityTier::Balanced,
            backend: InferenceBackend::Auto,
            scene_threshold: "0.15".into(),
            bypass_above_1080p: true,
        };

        let cases = [
            (
                ResolvedBackend::Vstrt,
                "Backend.TRT(fp16=True, output_format=1",
            ),
            (ResolvedBackend::Vsov, "Backend.OV_GPU(fp16=True"),
            (ResolvedBackend::VsortDml, "Backend.ORT_DML(fp16=True"),
        ];

        for (backend, expected_expr) in cases {
            let script = generate_vsmlrt_script(&cfg, packs_dir, backend);
            assert!(script.contains("from vsmlrt import Backend, RIFE, RIFEModel"));
            assert!(script.contains("vsmlrt.models_path = _MODEL_DIR"));
            assert!(script.contains("vsmlrt.trtexec_path = _trt_cand"));
            assert!(script.contains("RIFEModel.v4_22_lite"));
            assert!(
                script.contains(expected_expr),
                "missing {expected_expr} for {backend:?}"
            );
            assert!(script.contains("clip.height > 1088"));
            assert!(!script.contains("from vsrife import"));
            assert!(!script.contains("torch_tensorrt"));
        }

        let high_cfg = RifeScriptConfig {
            mode: "60fps".to_owned(),
            quality: QualityTier::High,
            ..cfg
        };
        let high_script = generate_vsmlrt_script(&high_cfg, packs_dir, ResolvedBackend::Vstrt);
        assert!(high_script.contains("RIFEModel.v4_26"));
        assert!(high_script.contains("Fraction(60, 1) / _source"));
        assert!(high_script.contains("video_player=True"));

        let prewarm = build_prewarm_vsmlrt_script(&high_cfg, packs_dir, ResolvedBackend::Vsov);
        assert!(prewarm.contains("Backend.OV_GPU"));
        assert!(!prewarm.contains("cache_dir="));
        assert!(prewarm.contains("BlankClip(width=1920, height=1080, format=vs.RGBS"));
    }

    #[test]
    fn only_counts_matching_1080p_engine_files() {
        let tmp = std::env::temp_dir().join(format!("nexus-engine-{}", std::process::id()));
        fs::create_dir_all(&tmp).unwrap();
        for suffix in [
            "256x128_fp16_x.engine",
            "1920x1088_fp16_x.engine.cache",
            "1920x1088_fp16_x.engine.cache.lock",
            "1920x1088_fp16_x.engine",
        ] {
            fs::write(tmp.join(format!("rife_v4.26.onnx.{suffix}")), [1; 1024]).unwrap();
        }
        fs::write(
            tmp.join("rife_v4.26.onnx.1920x1088_fp16_partial.engine"),
            [],
        )
        .unwrap();
        assert_eq!(count_cached_engines(&tmp, QualityTier::High), 1);
        let marker = tmp.join("rife_v4.22_lite.onnx.1920x1088_fp16_verified");
        fs::write(tmp.join("da2d9077.engine"), [1; 1024]).unwrap();
        assert_eq!(count_cached_engines(&tmp, QualityTier::Balanced), 0);
        fs::write(marker, "d5e97937.engine").unwrap();
        let engine = tmp.join("d5e97937.engine");
        fs::write(&engine, [1; 1024]).unwrap();
        assert_eq!(count_cached_engines(&tmp, QualityTier::Balanced), 1);
        fs::write(engine, []).unwrap();
        assert_eq!(count_cached_engines(&tmp, QualityTier::Balanced), 0);
        fs::remove_dir_all(tmp).unwrap();
    }

    #[test]
    fn parses_tiered_config_from_json() {
        let cfg = RifeScriptConfig::from_json(&json!({
            "tier": "native-smooth",
            "mode": "60fps",
            "quality": "high",
            "backend": "vsort-dml",
            "bypassAbove1080p": false,
        }));
        assert_eq!(cfg.tier, InterpolationTier::NativeSmooth);
        assert_eq!(cfg.mode, "60fps");
        assert_eq!(cfg.quality, QualityTier::High);
        assert_eq!(cfg.backend, InferenceBackend::VsortDml);
        assert!(!cfg.bypass_above_1080p);
    }

    #[test]
    fn copy_back_hwdec_detection_recognizes_safe_modes() {
        assert!(is_copy_back_hwdec("auto-copy"));
        assert!(is_copy_back_hwdec("vaapi-copy"));
        assert!(is_copy_back_hwdec("no"));
        assert!(!is_copy_back_hwdec("auto-safe"));
        assert!(!is_copy_back_hwdec("vaapi"));
    }

    #[test]
    fn resolves_versioned_dirs_from_installed_json_and_falls_back_to_legacy() {
        let tmp = std::env::temp_dir().join(format!("nexus-rife-ver-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("runtime/2026.12.29/lib/python3.12/site-packages/vapoursynth"))
            .unwrap();
        fs::write(
            tmp.join(
                "runtime/2026.12.29/lib/python3.12/site-packages/vapoursynth/libvapoursynth-script.so.0",
            ),
            b"ELF",
        )
        .unwrap();
        fs::create_dir_all(tmp.join("backends/vstrt/2026.12.29")).unwrap();
        fs::create_dir_all(tmp.join("models/rife-v4.22-lite/2026.12.29")).unwrap();
        fs::write(
            tmp.join("installed.json"),
            r#"{"schemaVersion":1,"runtime":{"active":"2026.12.29"},"backends":{"vstrt":{"active":"2026.12.29"}},"models":{"rife-v4.22-lite":{"active":"2026.12.29"}}}"#,
        )
        .unwrap();

        assert_eq!(active_runtime_dir(&tmp), tmp.join("runtime/2026.12.29"));
        assert_eq!(
            active_backend_dir(&tmp, ResolvedBackend::Vstrt),
            tmp.join("backends/vstrt/2026.12.29")
        );
        assert_eq!(
            active_model_dir(&tmp, QualityTier::Balanced),
            tmp.join("models/rife-v4.22-lite/2026.12.29")
        );
        assert!(
            resolve_managed_vsscript_so(&active_runtime_dir(&tmp))
                .unwrap()
                .ends_with("libvapoursynth-script.so.0")
        );

        let cache = backend_cache_dir_for(
            &tmp,
            "nvidia-0x28e0-570.124",
            ResolvedBackend::Vstrt,
            "2026.12.29",
            QualityTier::High,
        );
        assert_eq!(
            cache,
            tmp.join("cache/nvidia-0x28e0-570.124/vstrt-2026.12.29/rife-v4.26")
        );

        let rolled_back = backend_cache_dir_for(
            &tmp,
            "gpu",
            ResolvedBackend::Vstrt,
            "2026.12.30",
            QualityTier::Balanced,
        );
        assert!(rolled_back.ends_with("rife-v4.22-lite/2026.12.29"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn translates_raw_rife_errors_into_user_friendly_messages() {
        assert_eq!(
            translate_rife_error("ModuleNotFoundError: No module named 'vapoursynth'").0,
            "runtime_incomplete"
        );
        assert_eq!(
            translate_rife_error("self-test subprocess timed out after 30s").0,
            "self_test_timeout"
        );
        assert_eq!(
            translate_rife_error("TensorRT nvinfer insufficient driver").0,
            "driver_incompatible"
        );
        assert_eq!(
            translate_rife_error("CUDA out of memory").0,
            "out_of_memory"
        );
        assert_eq!(
            translate_rife_error("subprocess crashed by signal (SIGSEGV)").0,
            "subprocess_crashed"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn upserts_vapoursynth_r75_toml_entry_without_clobbering_system_python() {
        let existing = "\"/usr/lib/python3.14/site-packages/vapoursynth/libvsscript.so\" = [\"/usr/bin/python\",\"/usr/lib/libpython3.14.so.1.0\",\"1796731867\"]\n";
        let so = Path::new(
            "/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/lib/python3.12/site-packages/vapoursynth/libvsscript.so",
        );
        let py = Path::new("/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/bin/python3.12");
        let libpy = Path::new(
            "/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/lib/libpython3.12.so.1.0",
        );

        let added = upsert_vapoursynth_toml_content(existing, so, py, libpy);
        assert!(added.contains("/usr/lib/python3.14/site-packages/vapoursynth/libvsscript.so"));
        assert!(added.contains(
            "\"/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/lib/python3.12/site-packages/vapoursynth/libvsscript.so\" = [\"/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/bin/python3.12\",\"/home/u/.local/share/nexus/ai-packs/runtime/2026.12.29/lib/libpython3.12.so.1.0\"]"
        ));

        // Calling again is idempotent (no duplicate line)
        let idempotent = upsert_vapoursynth_toml_content(&added, so, py, libpy);
        assert_eq!(idempotent, added);
    }
}
