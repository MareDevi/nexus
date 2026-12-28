//! RIFE frame interpolation via native VapourSynth API 4 (`vapoursynth-plugin-rife-ncnn-vulkan`).
//!
//! Responsibilities:
//! 1. Probe whether the linked `libmpv` has VapourSynth filter support compiled in.
//! 2. Probe whether the API 4 `core.rife.RIFE` Vulkan plugin is available.
//! 3. Generate a clean `.vpy` VapourSynth script with scene-change detection and 4K bypass.
//! 4. Coordinate `hwdec` switching to `auto-copy` while RIFE is enabled and restore on disable.

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

use serde_json::{Value as JsonValue, json};

use crate::mpv::{self, mpv_handle};

static SAVED_HWDEC: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RifeScriptConfig {
    pub mode: String, // "2x" | "60fps"
    pub scene_threshold: String,
    pub bypass_above_1080p: bool,
}

impl Default for RifeScriptConfig {
    fn default() -> Self {
        Self {
            mode: "2x".to_owned(),
            scene_threshold: "0.15".to_owned(),
            bypass_above_1080p: true,
        }
    }
}

impl RifeScriptConfig {
    pub fn from_json(args: &JsonValue) -> Self {
        let mut cfg = Self::default();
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
            return PathBuf::from(home).join(".local/share/nexus/rife");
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

fn probe_python_rife_plugin() -> Option<bool> {
    let script = r#"
import vapoursynth as vs
print("1" if hasattr(vs.core, "rife") else "0")
"#;
    let output = Command::new("python3").args(["-c", script]).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Some(stdout.trim() == "1")
}

fn scan_rife_plugin_files(extra_dirs: &[PathBuf]) -> bool {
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
    let filenames = ["librife.so", "RIFE.dll", "rife.dll"];
    dirs.iter()
        .any(|dir| filenames.iter().any(|name| dir.join(name).is_file()))
}

/// Returns a JSON report of host VapourSynth + `vs-rife-vulkan` capabilities.
pub fn probe_rife_capabilities_json() -> String {
    let data_dir = resolve_rife_data_dir();
    let plugins_dir = data_dir.join("plugins");
    let mpv_vs = probe_mpv_vapoursynth_support();
    let rife_plugin = probe_python_rife_plugin()
        .unwrap_or_else(|| scan_rife_plugin_files(&[plugins_dir]));

    json!({
        "mpvVapourSynthSupported": mpv_vs,
        "rifePluginAvailable": rife_plugin,
        "rifeDataDir": data_dir.to_string_lossy(),
    })
    .to_string()
}

pub fn generate_rife_script(cfg: &RifeScriptConfig) -> String {
    let bypass_guard = if cfg.bypass_above_1080p {
        "if clip.height > 1088:\n    clip.set_output()\nelse:\n"
    } else {
        "if True:\n"
    };
    let rate_args = if cfg.mode == "60fps" {
        "fps_num=60000, fps_den=1001"
    } else {
        "factor_num=2, factor_den=1"
    };

    format!(
        r#"# Auto-generated by Nexus (VapourSynth API 4 vs-rife-vulkan pipeline)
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
    fs::write(&script_path, generate_rife_script(&cfg))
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
    fn script_generator_emits_api4_rife_vulkan_pipeline_with_bypass() {
        let s2x = generate_rife_script(&RifeScriptConfig {
            mode: "2x".into(),
            bypass_above_1080p: true,
            ..Default::default()
        });
        assert!(s2x.contains("core.rife.RIFE("));
        assert!(s2x.contains("factor_num=2, factor_den=1"));
        assert!(s2x.contains("clip.height > 1088"));

        let s60 = generate_rife_script(&RifeScriptConfig {
            mode: "60fps".into(),
            bypass_above_1080p: false,
            ..Default::default()
        });
        assert!(s60.contains("fps_num=60000, fps_den=1001"));
        assert!(s60.contains("if True:"));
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
