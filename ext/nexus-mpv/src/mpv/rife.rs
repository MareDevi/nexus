//! RIFE frame interpolation via VapourSynth + `vs-mlrt`.
//!
//! Responsibilities:
//! 1. Probe whether the linked `libmpv` has VapourSynth filter support compiled in.
//! 2. Scan standard VapourSynth plugin directories for `vs-mlrt` backends
//!    (`vsncnn-vk`, `vstrt`, `vsort-cuda`, `vsov`, `vsort-cpu`) and models.
//! 3. Generate a clean `.vpy` VapourSynth script using `vsmlrt.RIFE`.
//! 4. Coordinate `hwdec` switching to `auto-copy` while RIFE is enabled and restore on disable.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value as JsonValue, json};

use crate::mpv::{self, mpv_handle};

static SAVED_HWDEC: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RifeScriptConfig {
    pub backend: String,
    pub mode: String, // "2x" | "60fps"
    pub scene_threshold: String,
    pub bypass_above_1080p: bool,
    pub model_name: String,
}

impl Default for RifeScriptConfig {
    fn default() -> Self {
        Self {
            backend: "vsncnn-vk".to_owned(),
            mode: "2x".to_owned(),
            scene_threshold: "0.15".to_owned(),
            bypass_above_1080p: true,
            model_name: "rife_v4.25_lite".to_owned(),
        }
    }
}

impl RifeScriptConfig {
    pub fn from_json(args: &JsonValue) -> Self {
        let mut cfg = Self::default();
        if let Some(b) = args.get("backend").and_then(JsonValue::as_str)
            && matches!(b, "vsncnn-vk" | "vstrt" | "vsort-cuda" | "vsov" | "vsort-cpu")
        {
            cfg.backend = b.to_owned();
        }
        if let Some(m) = args.get("mode").and_then(JsonValue::as_str)
            && matches!(m, "2x" | "60fps")
        {
            cfg.mode = m.to_owned();
        }
        if let Some(sc) = args.get("sceneThreshold").and_then(JsonValue::as_f64)
            && sc.is_finite()
        {
            cfg.scene_threshold = format!("{:.2}", sc.clamp(0.05, 0.5));
        }
        if let Some(bypass) = args.get("bypassAbove1080p").and_then(JsonValue::as_bool) {
            cfg.bypass_above_1080p = bypass;
        }
        if let Some(model) = args.get("model").and_then(JsonValue::as_str) {
            let clean: String = model
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '.' || *c == '-')
                .take(48)
                .collect();
            if !clean.is_empty() {
                cfg.model_name = clean;
            }
        }
        cfg
    }
}

pub fn resolve_rife_data_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg).join("nexus").join("rife");
        }
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home)
                .join(".local/share/nexus/rife");
        }
    }
    #[cfg(windows)]
    {
        if let Ok(app_data) = std::env::var("LOCALAPPDATA")
            && !app_data.trim().is_empty()
        {
            return PathBuf::from(app_data).join("Nexus").join("rife");
        }
    }
    std::env::temp_dir().join("nexus-rife")
}

/// Probes whether the linked `libmpv` has VapourSynth filter support compiled in.
pub fn probe_mpv_vapoursynth_support() -> bool {
    unsafe {
        let handle = mpv::mpv_create();
        if handle.is_null() {
            return false;
        }
        let _ = mpv::set_option_str(handle, "vo", "null");
        let _ = mpv::set_option_str(handle, "ao", "null");
        let _ = mpv::set_option_str(handle, "config", "no");
        let supported = if mpv::mpv_initialize(handle) >= 0 {
            // Query mpv's built-in filter list or test option syntax for vapoursynth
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

fn scan_vs_mlrt_backends(extra_dirs: &[PathBuf]) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = extra_dirs.to_vec();
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/lib/vapoursynth"));
        dirs.push(PathBuf::from("/usr/lib64/vapoursynth"));
        dirs.push(PathBuf::from("/usr/local/lib/vapoursynth"));
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(PathBuf::from(home).join(".local/lib/vapoursynth"));
        }
    }
    let patterns: [(&str, &[&str]); 5] = [
        ("vsncnn-vk", &["libvsncnn.so", "vsncnn.dll"]),
        ("vstrt", &["libvstrt.so", "vstrt.dll"]),
        ("vsort-cuda", &["libvsort.so", "vsort.dll"]),
        ("vsov", &["libvsov.so", "vsov.dll"]),
        ("vsort-cpu", &["libvsort.so", "vsort.dll"]),
    ];

    let mut found = Vec::new();
    for (backend, files) in patterns {
        let exists = dirs.iter().any(|dir| {
            files.iter().any(|name| dir.join(name).is_file())
        });
        if exists {
            found.push(backend.to_owned());
        }
    }
    found
}

fn scan_models(models_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(models_dir) else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str()
            && (name.ends_with(".onnx") || name.ends_with(".param") || entry.path().is_dir())
        {
            models.push(name.to_owned());
        }
    }
    models.sort();
    models
}

/// Returns a JSON report of host RIFE / VapourSynth / vs-mlrt capabilities.
pub fn probe_rife_capabilities_json() -> String {
    let data_dir = resolve_rife_data_dir();
    let plugins_dir = data_dir.join("plugins");
    let models_dir = data_dir.join("models");
    let mpv_vs = probe_mpv_vapoursynth_support();
    let backends = scan_vs_mlrt_backends(&[plugins_dir]);
    let models = scan_models(&models_dir);

    json!({
        "mpvVapourSynthSupported": mpv_vs,
        "availableBackends": backends,
        "modelsDir": models_dir.to_string_lossy(),
        "detectedModels": models,
    })
    .to_string()
}

pub fn generate_vs_mlrt_rife_script(cfg: &RifeScriptConfig) -> String {
    let backend_expr = match cfg.backend.as_str() {
        "vstrt" => "vsmlrt.BackendV2.TRT()",
        "vsort-cuda" => "vsmlrt.BackendV2.ORT_CUDA()",
        "vsov" => "vsmlrt.BackendV2.OV_GPU()",
        "vsort-cpu" => "vsmlrt.BackendV2.ORT_CPU()",
        _ => "vsmlrt.BackendV2.NCNN_VK()",
    };
    let target_block = if cfg.mode == "60fps" {
        "    target_fps = 60.0\n    mul = max(2, int(round(target_fps / max(src_fps, 1.0))))"
    } else {
        "    mul = 2"
    };
    let bypass_guard = if cfg.bypass_above_1080p {
        "if clip.height > 1088:\n    clip.set_output()\nelse:\n"
    } else {
        "if True:\n"
    };

    format!(
        r#"# Auto-generated by Nexus (vs-mlrt RIFE pipeline)
import vapoursynth as vs
import vsmlrt

core = vs.core
clip = video_in
src_fps = container_fps if container_fps > 0 else 23.976

{bypass_guard}    clip_rgb = clip.resize.Bicubic(format=vs.RGBS, matrix_in_s="709")
{target_block}
    interp = vsmlrt.RIFE(
        clip_rgb,
        multi=mul,
        scale=1.0,
        ensemble=False,
        sc=True,
        backend={backend_expr},
    )
    out = interp.resize.Bicubic(format=clip.format.id, matrix_s="709")
    out.set_output()
"#
    )
}

pub fn is_copy_back_hwdec(hwdec: &str) -> bool {
    let trimmed = hwdec.trim();
    trimmed == "no" || trimmed.ends_with("-copy") || trimmed == "auto-copy"
}

/// Applies or disables the RIFE VapourSynth filter on `handle`, coordinating `hwdec` cleanly.
pub unsafe fn apply_rife_command(handle: *mut mpv_handle, args: &JsonValue) -> Result<bool, String> {
    let enabled = args
        .get("enabled")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);

    if !enabled {
        let _ = unsafe { mpv::run_command(handle, &["vf", "remove", "@nexus_rife"]) };
        if let Ok(mut saved) = SAVED_HWDEC.lock()
            && let Some(prev_hwdec) = saved.take()
        {
            let _ = unsafe { mpv::set_property_str(handle, "hwdec", &prev_hwdec) };
        }
        return Ok(false);
    }

    let cfg = RifeScriptConfig::from_json(args);
    let data_dir = resolve_rife_data_dir();
    fs::create_dir_all(&data_dir).map_err(|e| format!("create rife dir failed: {e}"))?;
    let script_path = data_dir.join("nexus_rife.vpy");
    fs::write(&script_path, generate_vs_mlrt_rife_script(&cfg))
        .map_err(|e| format!("write rife script failed: {e}"))?;

    // Coordinate hwdec -> auto-copy while RIFE is active so frames can enter VapourSynth
    if let Some(current_hwdec) = unsafe { mpv::get_property_str(handle, "hwdec") }
        && !is_copy_back_hwdec(&current_hwdec)
    {
        if let Ok(mut saved) = SAVED_HWDEC.lock()
            && saved.is_none()
        {
            *saved = Some(current_hwdec);
        }
        let _ = unsafe { mpv::set_property_str(handle, "hwdec", "auto-copy") };
    }

    let filter_spec = format!(
        "@nexus_rife:vapoursynth=file={}:buffered-frames=4:concurrent-frames=4",
        script_path.to_string_lossy()
    );
    let _ = unsafe { mpv::run_command(handle, &["vf", "remove", "@nexus_rife"]) };
    unsafe { mpv::run_command(handle, &["vf", "add", &filter_spec]) }?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_generator_uses_vs_mlrt_backends_and_1080p_bypass() {
        let script = generate_vs_mlrt_rife_script(&RifeScriptConfig {
            backend: "vstrt".into(),
            mode: "60fps".into(),
            bypass_above_1080p: true,
            ..Default::default()
        });
        assert!(script.contains("import vsmlrt"));
        assert!(script.contains("vsmlrt.BackendV2.TRT()"));
        assert!(script.contains("target_fps = 60.0"));
        assert!(script.contains("clip.height > 1088"));
    }

    #[test]
    fn copy_back_hwdec_detection_recognizes_safe_modes() {
        assert!(is_copy_back_hwdec("auto-copy"));
        assert!(is_copy_back_hwdec("vaapi-copy"));
        assert!(is_copy_back_hwdec("no"));
        assert!(!is_copy_back_hwdec("auto-safe"));
        assert!(!is_copy_back_hwdec("vaapi"));
    }
}
