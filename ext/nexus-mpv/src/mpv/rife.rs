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
use std::process::Command;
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
            && matches!(
                b,
                "vs-rife-vulkan" | "vsncnn-vk" | "vstrt" | "vsort-cuda" | "vsov" | "vsort-cpu"
            )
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

struct PythonVsProbe {
    backends: Vec<String>,
    vsmlrt_available: bool,
}

fn probe_python_vapoursynth(data_dir: &Path) -> Option<PythonVsProbe> {
    let dir_str = data_dir.to_string_lossy();
    let script = r#"
import importlib.util, json, sys
if len(sys.argv) > 1 and sys.argv[1] and sys.argv[1] not in sys.path:
    sys.path.insert(0, sys.argv[1])
out = {"backends": [], "vsmlrt": False}
try:
    import vapoursynth as vs
    c = vs.core
    if hasattr(c, "rife"):
        out["backends"].append("vs-rife-vulkan")
    if hasattr(c, "ncnn"):
        out["backends"].append("vsncnn-vk")
    if hasattr(c, "trt"):
        out["backends"].append("vstrt")
    if hasattr(c, "ort"):
        out["backends"].extend(["vsort-cuda", "vsort-cpu"])
    if hasattr(c, "ov"):
        out["backends"].append("vsov")
    out["vsmlrt"] = importlib.util.find_spec("vsmlrt") is not None
except Exception:
    pass
print(json.dumps(out))
"#;
    let output = Command::new("python3")
        .args(["-c", script, dir_str.as_ref()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: JsonValue = serde_json::from_str(stdout.trim()).ok()?;
    let backends = parsed
        .get("backends")
        .and_then(JsonValue::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let vsmlrt_available = parsed
        .get("vsmlrt")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    Some(PythonVsProbe {
        backends,
        vsmlrt_available,
    })
}

fn scan_vs_mlrt_backends(extra_dirs: &[PathBuf]) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = extra_dirs.to_vec();
    #[cfg(target_os = "linux")]
    {
        dirs.push(PathBuf::from("/usr/lib/vapoursynth"));
        dirs.push(PathBuf::from("/usr/lib64/vapoursynth"));
        dirs.push(PathBuf::from("/usr/local/lib/vapoursynth"));
        if let Ok(entries) = fs::read_dir("/usr/lib") {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str()
                    && name.starts_with("python3.")
                {
                    dirs.push(entry.path().join("site-packages/vapoursynth/plugins"));
                }
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            dirs.push(PathBuf::from(home).join(".local/lib/vapoursynth"));
        }
    }
    let patterns: [(&str, &[&str]); 6] = [
        ("vs-rife-vulkan", &["librife.so", "rife.dll"]),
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
    let py_probe = probe_python_vapoursynth(&data_dir);
    let (backends, vsmlrt_available) = match py_probe {
        Some(p) => (p.backends, p.vsmlrt_available),
        None => (scan_vs_mlrt_backends(&[plugins_dir]), data_dir.join("vsmlrt.py").is_file()),
    };
    let models = scan_models(&models_dir);

    json!({
        "mpvVapourSynthSupported": mpv_vs,
        "vsmlrtAvailable": vsmlrt_available,
        "availableBackends": backends,
        "rifeDataDir": data_dir.to_string_lossy(),
        "modelsDir": models_dir.to_string_lossy(),
        "detectedModels": models,
    })
    .to_string()
}

pub fn generate_vs_mlrt_rife_script(cfg: &RifeScriptConfig) -> String {
    generate_vs_mlrt_rife_script_with_dir(cfg, &resolve_rife_data_dir())
}

pub fn generate_vs_mlrt_rife_script_with_dir(cfg: &RifeScriptConfig, data_dir: &Path) -> String {
    let bypass_guard = if cfg.bypass_above_1080p {
        "if clip.height > 1088:\n    clip.set_output()\nelse:\n"
    } else {
        "if True:\n"
    };

    if cfg.backend == "vs-rife-vulkan" {
        let rate_args = if cfg.mode == "60fps" {
            "fps_num=60000, fps_den=1001"
        } else {
            "factor_num=2, factor_den=1"
        };
        return format!(
            r#"# Auto-generated by Nexus (VapourSynth API 4 rife-ncnn-vulkan pipeline)
import vapoursynth as vs

core = vs.core
clip = video_in

{bypass_guard}    if hasattr(core, "misc"):
        clip = core.misc.SCDetect(clip, threshold={sc})
    clip_rgb = clip.resize.Bicubic(format=vs.RGBS, matrix_in_s="709")
    interp = core.rife.RIFE(clip_rgb, {rate_args}, sc=hasattr(core, "misc"))
    out = interp.resize.Bicubic(format=clip.format.id, matrix_s="709")
    out.set_output()
"#,
            sc = cfg.scene_threshold,
        );
    }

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
    let escaped_dir = data_dir
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");

    format!(
        r#"# Auto-generated by Nexus (vs-mlrt RIFE pipeline)
import sys
_nexus_rife_dir = "{escaped_dir}"
if _nexus_rife_dir and _nexus_rife_dir not in sys.path:
    sys.path.insert(0, _nexus_rife_dir)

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
        let script = generate_vs_mlrt_rife_script_with_dir(
            &RifeScriptConfig {
                backend: "vstrt".into(),
                mode: "60fps".into(),
                bypass_above_1080p: true,
                ..Default::default()
            },
            Path::new("/tmp/nexus-rife-test"),
        );
        assert!(script.contains("sys.path.insert(0, _nexus_rife_dir)"));
        assert!(script.contains("/tmp/nexus-rife-test"));
        assert!(script.contains("import vsmlrt"));
        assert!(script.contains("vsmlrt.BackendV2.TRT()"));
        assert!(script.contains("target_fps = 60.0"));
        assert!(script.contains("clip.height > 1088"));

        let native_vk = generate_vs_mlrt_rife_script_with_dir(
            &RifeScriptConfig {
                backend: "vs-rife-vulkan".into(),
                mode: "2x".into(),
                bypass_above_1080p: true,
                ..Default::default()
            },
            Path::new("/tmp/nexus-rife-test"),
        );
        assert!(native_vk.contains("core.rife.RIFE("));
        assert!(native_vk.contains("factor_num=2, factor_den=1"));
        assert!(!native_vk.contains("import vsmlrt"));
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
