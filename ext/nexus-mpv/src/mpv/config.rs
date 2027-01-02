//! MPV configuration directory resolution, keyboard/quality baseline options,
//! and HTTP header formatting helpers.

#[cfg(any(target_os = "linux", windows))]
use super::ffi::{mpv_handle, set_option_str};

#[derive(Debug, PartialEq, Eq)]
pub struct MpvConfigPaths {
    pub dir: std::path::PathBuf,
    pub mpv_conf: std::path::PathBuf,
    pub input_conf: std::path::PathBuf,
}

/// Resolves `mpv.conf` and `input.conf` inside a user-selected MPV configuration directory.
pub fn resolve_mpv_conf_in_dir(config_dir: &str) -> Option<MpvConfigPaths> {
    let trimmed = config_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dir = std::path::PathBuf::from(trimmed);
    let mpv_conf = dir.join("mpv.conf");
    let input_conf = dir.join("input.conf");
    Some(MpvConfigPaths {
        dir,
        mpv_conf,
        input_conf,
    })
}

/// Nexus forwards unhandled keys via `keypress`. Keep input.conf overrides and
/// mpv defaults (such as screenshot) without a second keyboard event source.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn configure_keyboard(handle: *mut mpv_handle, has_config_dir: bool) {
    unsafe {
        let defaults = if has_config_dir { "yes" } else { "no" };
        let _ = set_option_str(handle, "input-default-bindings", defaults);
        let _ = set_option_str(handle, "input-vo-keyboard", "no");
    }
}

/// High-quality mpv baseline options applied in Nexus built-in shader mode
/// (when no external `mpvConfigDir` is configured).
pub const BUILTIN_QUALITY_BASELINE: &[(&str, &str)] = &[
    ("scale", "ewa_lanczos"),
    ("cscale", "mitchell"),
    ("dscale", "catmull_rom"),
    ("linear-downscaling", "no"),
    ("sigmoid-upscaling", "yes"),
    ("correct-downscaling", "yes"),
    ("deband", "yes"),
    ("deband-iterations", "2"),
    ("deband-threshold", "32"),
    ("deband-range", "16"),
    ("dither", "fruit"),
    ("dither-depth", "auto"),
];

/// Applies Nexus's built-in high-quality scaling and debanding baseline before `mpv_initialize()`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn apply_builtin_quality_baseline(handle: *mut mpv_handle) {
    for &(name, value) in BUILTIN_QUALITY_BASELINE {
        let _ = unsafe { set_option_str(handle, name, value) };
    }
}

#[cfg(any(target_os = "linux", windows))]
pub unsafe fn configure_shader_cache(handle: *mut mpv_handle, backend: &str) {
    use std::{env, path::PathBuf};
    let absolute = |key| {
        env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    #[cfg(windows)]
    let base = absolute("LOCALAPPDATA").map(|p| p.join("nexus/cache"));
    #[cfg(target_os = "linux")]
    let base = absolute("XDG_CACHE_HOME")
        .or_else(|| absolute("HOME").map(|p| p.join(".cache")))
        .map(|p| p.join("nexus"));

    let configure = || -> Result<(), String> {
        let dir = base
            .ok_or("no absolute cache directory")?
            .join("mpv/shaders")
            .join(backend);
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.to_str().ok_or("non-UTF8 cache path")?;
        unsafe {
            set_option_str(handle, "gpu-shader-cache-dir", path)?;
            set_option_str(handle, "gpu-shader-cache", "yes")?;
        }
        Ok(())
    };
    if let Err(err) = configure() {
        nexus_diagnostics::record(nexus_diagnostics::Event::log(
            "mpv",
            "warn",
            format!("Shader cache unavailable ({backend}): {err}"),
        ));
    }
}

/// Formats an HTTP header map into individual `Key: Value` entries for mpv's `http-header-fields` array.
pub fn format_mpv_http_header_entries(headers: &[(String, String)]) -> Vec<String> {
    headers
        .iter()
        .filter(|(k, v)| !k.trim().is_empty() && !v.trim().is_empty())
        .map(|(k, v)| format!("{}: {}", k.trim(), v.trim()))
        .collect()
}

/// Formats an HTTP header map into mpv's `http-header-fields` option format (`K: V,K2: V2`).
#[allow(dead_code)]
pub fn format_mpv_http_headers(headers: &[(String, String)]) -> String {
    format_mpv_http_header_entries(headers).join(",")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(target_os = "linux", windows))]
    use crate::mpv::ffi::*;

    #[test]
    fn formats_http_headers_for_mpv() {
        let headers = vec![
            ("X-Emby-Token".to_owned(), "abc123".to_owned()),
            ("  ".to_owned(), "ignored".to_owned()),
            ("User-Agent".to_owned(), "Nexus/1.0".to_owned()),
        ];
        assert_eq!(
            format_mpv_http_headers(&headers),
            "X-Emby-Token: abc123,User-Agent: Nexus/1.0"
        );
    }

    #[test]
    fn resolves_mpv_conf_in_selected_config_dir() {
        assert_eq!(resolve_mpv_conf_in_dir("   "), None);
        let paths = resolve_mpv_conf_in_dir("/home/u/.config/mpv").unwrap();
        assert_eq!(paths.dir, std::path::PathBuf::from("/home/u/.config/mpv"));
        assert_eq!(
            paths.mpv_conf,
            std::path::PathBuf::from("/home/u/.config/mpv/mpv.conf")
        );
        assert_eq!(
            paths.input_conf,
            std::path::PathBuf::from("/home/u/.config/mpv/input.conf")
        );
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn libmpv_loads_input_conf_and_executes_keypress_while_keeping_vo_libmpv() {
        use std::fs;

        let temp_dir =
            std::env::temp_dir().join(format!("nexus-mpv-input-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        // mpv.conf intentionally sets vo=gpu-next to ensure our vo=libmpv wins
        fs::write(temp_dir.join("mpv.conf"), "vo=gpu-next\nvolume=77\n").unwrap();
        fs::write(temp_dir.join("input.conf"), "CTRL+1 no-osd set volume 63\n").unwrap();

        #[cfg(target_os = "linux")]
        ensure_c_numeric_locale();
        let handle = unsafe { mpv_create() };
        assert!(!handle.is_null());

        let dir_str = temp_dir.to_string_lossy().into_owned();
        let input_str = temp_dir.join("input.conf").to_string_lossy().into_owned();
        unsafe {
            let _ = set_option_str(handle, "config", "yes");
            let _ = set_option_str(handle, "config-dir", &dir_str);
            let _ = set_option_str(handle, "input-conf", &input_str);
            let _ = set_option_str(handle, "vo", "libmpv");
            let _ = set_option_str(handle, "ao", "null");
            let _ = set_option_str(handle, "osc", "no");
            configure_keyboard(handle, true);
            let rc = mpv_initialize(handle);
            assert!(rc >= 0, "mpv_initialize failed: {}", error_message(rc));
            let _ = set_property_str(handle, "vo", "libmpv");
            let _ = set_property_str(handle, "osc", "no");
            let _ = set_property_str(handle, "osd-level", "1");

            assert_eq!(get_property_str(handle, "vo").as_deref(), Some("libmpv"));
            assert_eq!(
                get_property_str(handle, "input-default-bindings").as_deref(),
                Some("yes")
            );
            assert_eq!(
                get_property_str(handle, "input-vo-keyboard").as_deref(),
                Some("no")
            );
            // volume=77 from mpv.conf should be applied
            let vol_before = get_property_str(handle, "volume").unwrap_or_default();
            assert!(
                vol_before.starts_with("77"),
                "expected volume 77 from mpv.conf, got {vol_before}"
            );

            // keypress Ctrl+1 should execute CTRL+1 binding from input.conf
            run_command(handle, &["keypress", "Ctrl+1"]).expect("keypress failed");
            // Pump event queue briefly so mpv processes the queued input command
            for _ in 0..5 {
                let _ = mpv_wait_event(handle, 0.02);
            }
            let vol_after = get_property_str(handle, "volume").unwrap_or_default();
            assert!(
                vol_after.starts_with("63"),
                "expected volume 63 after Ctrl+1, got {vol_after}"
            );

            mpv_terminate_destroy(handle);
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
