//! RIFE frame interpolation via native VapourSynth API 4 (`HolyWu/vs-rife` + TensorRT FP16).
//!
//! Responsibilities:
//! 1. Probe whether the linked `libmpv` has VapourSynth filter support compiled in.
//! 2. Probe whether `vsrife` (and optional `torch_tensorrt`) is installed in Python.
//! 3. Generate a clean `.vpy` VapourSynth script using `from vsrife import rife` with
//!    `vs.RGBH` (FP16), `model="4.6"`, `trt=True`, persistent `trt_cache_dir`, and 4K bypass.
//! 4. Coordinate `hwdec` switching to `auto-copy` while RIFE is enabled and restore on disable.

use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread;

use serde_json::{Value as JsonValue, json};

use crate::mpv::{self, mpv_handle};

static SAVED_HWDEC: Mutex<Option<String>> = Mutex::new(None);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RifeScriptConfig {
    pub mode: String, // "2x" | "60fps"
    pub model: String,
    pub scene_threshold: String,
    pub bypass_above_1080p: bool,
    pub trt: bool,
}

impl Default for RifeScriptConfig {
    fn default() -> Self {
        Self {
            mode: "2x".to_owned(),
            model: "4.6".to_owned(),
            scene_threshold: "0.15".to_owned(),
            bypass_above_1080p: true,
            trt: true,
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
        if let Some(model) = args.get("model").and_then(JsonValue::as_str) {
            let clean: String = model
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
                .take(24)
                .collect();
            if !clean.is_empty() {
                cfg.model = clean;
            }
        }
        if let Some(sc) = args.get("sceneThreshold").and_then(JsonValue::as_f64)
            && sc.is_finite()
        {
            cfg.scene_threshold = format!("{:.2}", sc.clamp(0.05, 0.5));
        }
        if let Some(bypass) = args.get("bypassAbove1080p").and_then(JsonValue::as_bool) {
            cfg.bypass_above_1080p = bypass;
        }
        if let Some(trt) = args.get("trt").and_then(JsonValue::as_bool) {
            cfg.trt = trt;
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

struct VsRifeProbe {
    vsrife_available: bool,
    trt_available: bool,
}

fn probe_python_vsrife() -> VsRifeProbe {
    let script = r#"
import importlib.util, json
out = {
    "vsrife": importlib.util.find_spec("vsrife") is not None,
    "trt": importlib.util.find_spec("torch_tensorrt") is not None,
}
print(json.dumps(out))
"#;
    let Ok(output) = Command::new("python3").args(["-c", script]).output() else {
        return VsRifeProbe {
            vsrife_available: false,
            trt_available: false,
        };
    };
    if !output.status.success() {
        return VsRifeProbe {
            vsrife_available: false,
            trt_available: false,
        };
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: JsonValue = serde_json::from_str(stdout.trim()).unwrap_or(JsonValue::Null);
    VsRifeProbe {
        vsrife_available: parsed
            .get("vsrife")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
        trt_available: parsed
            .get("trt")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
    }
}

fn count_cached_trt_engines(cache_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.path().is_file()
                && e.file_name()
                    .to_str()
                    .is_some_and(|n| !n.starts_with('.'))
        })
        .count()
}

/// Returns a JSON report of host VapourSynth + `HolyWu/vs-rife` + TensorRT capabilities.
pub fn probe_rife_capabilities_json() -> String {
    let data_dir = resolve_rife_data_dir();
    let trt_cache_dir = data_dir.join("trt_cache");
    let mpv_vs = probe_mpv_vapoursynth_support();
    let py = probe_python_vsrife();
    let cached_engines = count_cached_trt_engines(&trt_cache_dir);

    json!({
        "mpvVapourSynthSupported": mpv_vs,
        "vsrifeAvailable": py.vsrife_available,
        "trtAvailable": py.trt_available,
        "trtCacheDir": trt_cache_dir.to_string_lossy(),
        "trtCachedEngines": cached_engines,
    })
    .to_string()
}

struct PrewarmState {
    result: Option<String>,
    waker: Option<Waker>,
}

struct PrewarmFuture {
    state: Arc<Mutex<PrewarmState>>,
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

pub fn build_prewarm_python_script(cfg: &RifeScriptConfig, trt_cache_dir: &Path) -> String {
    let rate_args = if cfg.mode == "60fps" {
        "fps_num=60000, fps_den=1001"
    } else {
        "factor_num=2, factor_den=1"
    };
    let trt_flag = if cfg.trt { "True" } else { "False" };
    let escaped_cache = trt_cache_dir
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    format!(
        r#"import vapoursynth as vs
from vsrife import rife
core = vs.core
clip = core.std.BlankClip(width=1920, height=1080, format=vs.RGBH, length=4, fpsnum=24000, fpsden=1001)
out = rife(
    clip,
    model="{model}",
    auto_download=True,
    {rate_args},
    sc=False,
    trt={trt_flag},
    trt_cache_dir="{escaped_cache}",
)
out.get_frame(0)
out.get_frame(1)
print("PREWARM_OK")
"#,
        model = cfg.model,
    )
}

/// Asynchronously downloads the RIFE model weights and builds a 1080p TensorRT FP16 engine cache.
pub fn prewarm_rife_engine_async(args_json: String) -> impl Future<Output = String> {
    let state = Arc::new(Mutex::new(PrewarmState {
        result: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    thread::spawn(move || {
        let parsed: JsonValue = serde_json::from_str(&args_json).unwrap_or(JsonValue::Null);
        let cfg = RifeScriptConfig::from_json(&parsed);
        let data_dir = resolve_rife_data_dir();
        let trt_cache_dir = data_dir.join("trt_cache");
        let outcome = match fs::create_dir_all(&trt_cache_dir) {
            Err(err) => json!({
                "ok": false,
                "cachedEngines": 0,
                "detail": format!("failed to create cache dir: {err}"),
            })
            .to_string(),
            Ok(()) => {
                let script = build_prewarm_python_script(&cfg, &trt_cache_dir);
                match Command::new("python3").args(["-c", &script]).output() {
                    Ok(out) if out.status.success() => {
                        let cached = count_cached_trt_engines(&trt_cache_dir);
                        json!({
                            "ok": true,
                            "cachedEngines": cached,
                            "detail": "",
                        })
                        .to_string()
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        let last_line = stderr
                            .lines()
                            .rev()
                            .find(|l| !l.trim().is_empty())
                            .unwrap_or("prewarm script failed")
                            .trim()
                            .to_owned();
                        json!({
                            "ok": false,
                            "cachedEngines": count_cached_trt_engines(&trt_cache_dir),
                            "detail": last_line,
                        })
                        .to_string()
                    }
                    Err(err) => json!({
                        "ok": false,
                        "cachedEngines": 0,
                        "detail": format!("python3 launch failed: {err}"),
                    })
                    .to_string(),
                }
            }
        };

        let mut guard = worker_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(outcome);
        if let Some(waker) = guard.waker.take() {
            waker.wake();
        }
    });
    PrewarmFuture { state }
}

pub fn generate_rife_script(cfg: &RifeScriptConfig, trt_cache_dir: &Path) -> String {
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
    let trt_flag = if cfg.trt { "True" } else { "False" };
    let escaped_cache = trt_cache_dir
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");

    format!(
        r#"# Auto-generated by Nexus (HolyWu/vs-rife + TensorRT FP16 pipeline)
import vapoursynth as vs
from vsrife import rife

core = vs.core
clip = video_in

{bypass_guard}    clip_fp16 = clip.resize.Bicubic(format=vs.RGBH, matrix_in_s="709")
    interp = rife(
        clip_fp16,
        model="{model}",
        auto_download=True,
        {rate_args},
        sc=hasattr(core, "misc"),
        sc_threshold={sc},
        trt={trt_flag},
        trt_cache_dir="{escaped_cache}",
    )
    out = interp.resize.Bicubic(format=clip.format.id, matrix_s="709")
    out.set_output()
"#,
        model = cfg.model,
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
    let trt_cache_dir = data_dir.join("trt_cache");
    fs::create_dir_all(&trt_cache_dir).map_err(|e| format!("create rife dir failed: {e}"))?;
    let script_path = data_dir.join("nexus_rife.vpy");
    fs::write(&script_path, generate_rife_script(&cfg, &trt_cache_dir))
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
    fn script_generator_emits_vsrife_tensorrt_fp16_pipeline() {
        let script = generate_rife_script(
            &RifeScriptConfig {
                mode: "2x".into(),
                model: "4.6".into(),
                bypass_above_1080p: true,
                trt: true,
                ..Default::default()
            },
            Path::new("/tmp/nexus-rife/trt_cache"),
        );
        assert!(script.contains("from vsrife import rife"));
        assert!(script.contains("format=vs.RGBH"));
        assert!(script.contains("model=\"4.6\""));
        assert!(script.contains("trt=True"));
        assert!(script.contains("sc=hasattr(core, \"misc\")"));
        assert!(script.contains("trt_cache_dir=\"/tmp/nexus-rife/trt_cache\""));
        assert!(script.contains("clip.height > 1088"));

        let prewarm = build_prewarm_python_script(
            &RifeScriptConfig::default(),
            Path::new("/tmp/nexus-rife/trt_cache"),
        );
        assert!(prewarm.contains("BlankClip(width=1920, height=1080, format=vs.RGBH"));
        assert!(prewarm.contains("auto_download=True"));
        assert!(prewarm.contains("out.get_frame(1)"));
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
