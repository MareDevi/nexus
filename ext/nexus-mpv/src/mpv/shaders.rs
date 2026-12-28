//! Bundled built-in GLSL shaders: allowlist validation, embedded asset
//! materialization, Windows D3D11 ArtCNN compatibility patching, and atomic
//! `glsl-shaders` updates via `MPV_FORMAT_NODE_ARRAY`.

#[cfg(any(target_os = "linux", windows))]
use std::ffi::{CString, c_char, c_int};
#[cfg(any(target_os = "linux", windows))]
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(any(target_os = "linux", windows))]
use super::ffi::{
    MPV_FORMAT_NODE, MPV_FORMAT_NODE_ARRAY, MPV_FORMAT_STRING, error_message, get_property_str,
    mpv_handle, mpv_node, mpv_node_list, mpv_node_u, mpv_set_property,
};

include!(concat!(env!("OUT_DIR"), "/builtin_shaders_embedded.rs"));

/// Returns whether `name` is in the compile-time allowlist of bundled built-in shaders.
pub fn is_known_builtin_shader(name: &str) -> bool {
    EMBEDDED_BUILTIN_SHADERS
        .binary_search_by_key(&name, |(n, _)| *n)
        .is_ok()
}

/// Validates that a shader filename is a plain leaf `.glsl` or `.hook` name
/// with no path traversal or separator characters.
pub fn is_valid_builtin_shader_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed != name {
        return false;
    }
    if !(trimmed.ends_with(".glsl") || trimmed.ends_with(".hook")) {
        return false;
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.contains(';')
        || trimmed.contains('\0')
    {
        return false;
    }
    true
}

/// Materializes missing or outdated embedded shaders into `target_dir`.
pub fn materialize_embedded_shaders_to(
    target_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    materialize_shaders(target_dir, EMBEDDED_BUILTIN_SHADERS)
}

fn materialize_shaders(
    target_dir: &std::path::Path,
    shaders: &[(&str, &[u8])],
) -> Result<std::path::PathBuf, String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

    std::fs::create_dir_all(target_dir)
        .map_err(|e| format!("failed to create shaders dir {}: {e}", target_dir.display()))?;
    for &(name, bytes) in shaders {
        let dest = target_dir.join(name);
        let needs_write = match std::fs::metadata(&dest) {
            Ok(meta) if meta.is_file() && meta.len() == bytes.len() as u64 => {
                std::fs::read(&dest).ok().as_deref() != Some(bytes)
            }
            _ => true,
        };
        if needs_write {
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = target_dir.join(format!(".{name}.{}.{seq}.tmp", std::process::id()));
            std::fs::write(&tmp, bytes)
                .map_err(|e| format!("failed to write shader {name}: {e}"))?;
            if let Err(e) = std::fs::rename(&tmp, &dest) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("failed to commit shader {name}: {e}"));
            }
        }
    }
    Ok(target_dir.to_path_buf())
}

#[cfg(windows)]
fn default_materialized_shaders_dir() -> std::path::PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(std::env::temp_dir)
        .join("nexus")
        .join("shaders")
        .join("builtin")
}

#[cfg(not(windows))]
fn default_materialized_shaders_dir() -> std::path::PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
        && !xdg.trim().is_empty()
    {
        return std::path::PathBuf::from(xdg.trim()).join("nexus/shaders/builtin");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    std::path::PathBuf::from(home).join(".local/share/nexus/shaders/builtin")
}

/// Resolves the bundled shaders directory across dev, packaged, and test environments.
/// Prefers `NEXUS_SHADERS_DIR` or exe-relative packaged assets, otherwise materializes
/// the embedded shaders into the user data directory.
pub fn resolve_builtin_shaders_dir() -> Option<std::path::PathBuf> {
    if let Ok(env_dir) = std::env::var("NEXUS_SHADERS_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            let p = std::path::PathBuf::from(trimmed);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        for candidate in [
            exe_dir.join("nsh/assets/assets/shaders"),
            exe_dir.join("assets/shaders"),
            exe_dir.join("../assets/shaders"),
            exe_dir.join("../share/nexus/shaders"),
        ] {
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    materialize_embedded_shaders_to(&default_materialized_shaders_dir()).ok()
}

/// Validates and resolves an ordered list of built-in shader filenames inside `shaders_dir`.
/// Enforces allowlist membership and canonicalized directory containment to prevent symlink escapes.
pub fn resolve_builtin_shader_paths(
    shaders_dir: &std::path::Path,
    filenames: &[String],
) -> Result<Vec<std::path::PathBuf>, String> {
    let canonical_dir = std::fs::canonicalize(shaders_dir)
        .map_err(|e| format!("invalid shaders dir {}: {e}", shaders_dir.display()))?;
    let mut resolved = Vec::with_capacity(filenames.len());
    for name in filenames {
        if !is_valid_builtin_shader_name(name) || !is_known_builtin_shader(name) {
            return Err(format!("invalid or unknown builtin shader: {name}"));
        }
        let path = shaders_dir.join(name);
        let canonical = std::fs::canonicalize(&path)
            .map_err(|_| format!("builtin shader not found: {}", path.display()))?;
        if !canonical.starts_with(&canonical_dir) || !canonical.is_file() {
            return Err(format!("shader escapes builtin dir: {name}"));
        }
        resolved.push(canonical);
    }
    Ok(resolved)
}

#[cfg(windows)]
fn d3d11_artcnn_source(source: &str) -> String {
    // mpv drops the file-level #extension, but shaderc still defines its macro.
    // Select the existing FP32 fallback in each hook.
    let mut shader = source.replace(
        "#ifdef GL_EXT_shader_explicit_arithmetic_types_float16",
        "#if 0",
    );
    // Only Depth-To-Space writes back to single-channel LUMA. Saved layers need RGBA.
    if let Some(start) = shader.rfind("(Depth-To-Space)") {
        let output = shader[start..].replacen("//!COMPONENTS 4", "//!COMPONENTS 1", 1);
        shader.replace_range(start.., &output);
    }
    shader
}

#[cfg(windows)]
fn prepare_d3d11_shaders(
    paths: &mut [std::path::PathBuf],
    cache: &std::path::Path,
) -> Result<(), String> {
    for path in paths {
        let Some(name @ ("ArtCNN_C4F16.glsl" | "ArtCNN_C4F32.glsl")) =
            path.file_name().and_then(|n| n.to_str())
        else {
            continue;
        };
        let source =
            std::fs::read_to_string(&*path).map_err(|e| format!("failed to read {name}: {e}"))?;
        let shader = d3d11_artcnn_source(&source);
        materialize_shaders(cache, &[(name, shader.as_bytes())])?;
        *path = cache.join(name);
    }
    Ok(())
}

/// Atomically replaces `glsl-shaders` on a live `mpv_handle` using `MPV_FORMAT_NODE_ARRAY`.
/// Atomic and immune to `:` characters inside filesystem paths.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn apply_builtin_shaders(
    handle: *mut mpv_handle,
    shaders_dir: &std::path::Path,
    filenames: &[String],
) -> Result<String, String> {
    let paths = resolve_builtin_shader_paths(shaders_dir, filenames)?;
    #[cfg(windows)]
    let paths = {
        let mut paths = paths;
        prepare_d3d11_shaders(&mut paths, &default_materialized_shaders_dir().join("d3d11"))?;
        paths
    };
    let c_prop = CString::new("glsl-shaders").unwrap();
    let mut c_strings = Vec::with_capacity(paths.len());
    for path in &paths {
        let s = path.to_string_lossy();
        c_strings.push(CString::new(s.as_ref()).map_err(|_| format!("invalid shader path: {s}"))?);
    }
    let mut nodes: Vec<mpv_node> = c_strings
        .iter()
        .map(|cs| mpv_node {
            u: mpv_node_u {
                string: cs.as_ptr() as *mut c_char,
            },
            format: MPV_FORMAT_STRING,
        })
        .collect();
    let mut list = mpv_node_list {
        num: nodes.len() as c_int,
        values: if nodes.is_empty() {
            ptr::null_mut()
        } else {
            nodes.as_mut_ptr()
        },
        keys: ptr::null_mut(),
    };
    let mut root = mpv_node {
        u: mpv_node_u {
            list: &mut list as *mut mpv_node_list,
        },
        format: MPV_FORMAT_NODE_ARRAY,
    };
    let rc = unsafe {
        mpv_set_property(
            handle,
            c_prop.as_ptr(),
            MPV_FORMAT_NODE,
            (&mut root as *mut mpv_node).cast(),
        )
    };
    if rc < 0 {
        return Err(format!(
            "mpv property `glsl-shaders` failed: {}",
            error_message(rc)
        ));
    }
    Ok(unsafe { get_property_str(handle, "glsl-shaders") }.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(target_os = "linux", windows))]
    use crate::mpv::{config::apply_builtin_quality_baseline, ffi::*};

    #[test]
    fn validates_builtin_shader_filenames_and_rejects_traversal() {
        assert!(is_valid_builtin_shader_name("CfL_Prediction.glsl"));
        assert!(is_valid_builtin_shader_name("ravu-zoom-ar-r3.hook"));
        assert!(!is_valid_builtin_shader_name(""));
        assert!(!is_valid_builtin_shader_name("../secret.glsl"));
        assert!(!is_valid_builtin_shader_name("sub/shader.glsl"));
        assert!(!is_valid_builtin_shader_name("a:b.glsl"));
        assert!(!is_valid_builtin_shader_name("readme.md"));
        assert!(!is_valid_builtin_shader_name(" CfL_Prediction.glsl"));
    }

    #[test]
    fn resolves_builtin_shaders_dir_and_bundled_files() {
        assert_eq!(EMBEDDED_BUILTIN_SHADERS.len(), 49);
        let temp_dir =
            std::env::temp_dir().join(format!("nexus-shaders-mat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&temp_dir);
        let dir = materialize_embedded_shaders_to(&temp_dir).expect("materialize should succeed");
        let files = vec![
            "CfL_Prediction.glsl".to_owned(),
            "SSimDownscaler.glsl".to_owned(),
            "ravu-zoom-ar-r3.hook".to_owned(),
        ];
        let paths = resolve_builtin_shader_paths(&dir, &files).expect("bundled shaders should exist");
        assert_eq!(paths.len(), 3);
        assert!(paths.iter().all(|p| p.is_file()));

        // Reject traversal and unknown allowlist names
        assert!(resolve_builtin_shader_paths(&dir, &["../etc/passwd.glsl".to_owned()]).is_err());
        assert!(resolve_builtin_shader_paths(&dir, &["unknown_custom.glsl".to_owned()]).is_err());

        // Reject symlink escape even with an allowlisted filename
        #[cfg(unix)]
        {
            let outside =
                std::env::temp_dir().join(format!("nexus-outside-{}.glsl", std::process::id()));
            std::fs::write(&outside, b"// outside").unwrap();
            let symlink_target = dir.join("CfL_Prediction.glsl");
            let _ = std::fs::remove_file(&symlink_target);
            std::os::unix::fs::symlink(&outside, &symlink_target).unwrap();
            let escape_res =
                resolve_builtin_shader_paths(&dir, &["CfL_Prediction.glsl".to_owned()]);
            assert!(escape_res.is_err(), "symlink escape must be rejected");
            let _ = std::fs::remove_file(&outside);
        }

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn libmpv_applies_builtin_quality_baseline_and_hot_switches_shaders() {
        let dir = resolve_builtin_shaders_dir().expect("assets/shaders should resolve");
        #[cfg(target_os = "linux")]
        ensure_c_numeric_locale();
        let handle = unsafe { mpv_create() };
        assert!(!handle.is_null());

        unsafe {
            let _ = set_option_str(handle, "vo", "libmpv");
            let _ = set_option_str(handle, "ao", "null");
            let _ = set_option_str(handle, "osc", "no");
            apply_builtin_quality_baseline(handle);
            let rc = mpv_initialize(handle);
            assert!(rc >= 0, "mpv_initialize failed: {}", error_message(rc));

            assert_eq!(
                get_property_str(handle, "scale").as_deref(),
                Some("ewa_lanczos")
            );
            assert_eq!(
                get_property_str(handle, "linear-downscaling").as_deref(),
                Some("no")
            );
            assert_eq!(get_property_str(handle, "deband").as_deref(), Some("yes"));

            let applied = apply_builtin_shaders(
                handle,
                &dir,
                &[
                    "CfL_Prediction.glsl".to_owned(),
                    "SSimDownscaler.glsl".to_owned(),
                ],
            )
            .expect("apply_builtin_shaders should succeed");
            assert!(applied.contains("CfL_Prediction.glsl"), "got: {applied}");
            assert!(applied.contains("SSimDownscaler.glsl"), "got: {applied}");

            let player = crate::playback::HandlePtr::new(handle);
            player.queue_shaders(vec!["SSimDownscaler.glsl".into()]);
            player.queue_shaders(vec!["CfL_Prediction.glsl".into()]);
            let latest = player.apply_pending_shaders().unwrap().unwrap();
            assert!(latest.contains("CfL_Prediction.glsl"));
            assert!(!latest.contains("SSimDownscaler.glsl"));
            assert!(player.apply_pending_shaders().is_none());

            player.queue_shaders(vec!["SSimDownscaler.glsl".into()]);
            player.queue_shaders(vec![]);
            let cleared = player.apply_pending_shaders().unwrap().unwrap();
            assert!(
                cleared.is_empty(),
                "expected empty glsl-shaders after clr, got: {cleared}"
            );

            mpv_terminate_destroy(handle);
        }
    }

    #[cfg(windows)]
    #[test]
    fn d3d11_artcnn_uses_fp32_and_only_reduces_final_luma() {
        let dir = std::env::temp_dir().join(format!("nexus-artcnn-{}", std::process::id()));
        materialize_embedded_shaders_to(&dir).unwrap();
        let files = ["ArtCNN_C4F16.glsl", "ArtCNN_C4F32.glsl", "CfL_Prediction.glsl"]
            .map(String::from);
        let mut paths = resolve_builtin_shader_paths(&dir, &files).unwrap();
        let original = paths.clone();
        prepare_d3d11_shaders(&mut paths, &dir.join("d3d11")).unwrap();
        assert_eq!(paths[2], original[2]);
        for i in 0..2 {
            assert_ne!(paths[i], original[i]);
            let shader = std::fs::read_to_string(&paths[i]).unwrap();
            assert!(!shader.contains("#ifdef GL_EXT_shader_explicit_arithmetic_types_float16"));
            let hooks: Vec<_> = shader.split("//!DESC").skip(1).collect();
            assert_eq!(hooks.len(), 8);
            assert!(hooks[..7].iter().all(|h| h.contains("//!COMPONENTS 4")));
            assert!(hooks[7].contains("//!COMPONENTS 1"));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn materialize_embedded_shaders_refreshes_same_length_content_changes() {
        let temp_dir = std::env::temp_dir().join(format!(
            "nexus-shader-refresh-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&temp_dir);

        materialize_embedded_shaders_to(&temp_dir).expect("initial materialize");
        let target = temp_dir.join("CfL_Prediction.glsl");
        let original = std::fs::read(&target).expect("read materialized shader");
        let mut stale = original.clone();
        stale[0] = if stale[0] == b'/' { b'#' } else { b'/' };
        assert_eq!(stale.len(), original.len());
        std::fs::write(&target, &stale).expect("write same-length stale shader");

        materialize_embedded_shaders_to(&temp_dir).expect("refresh materialize");
        let refreshed = std::fs::read(&target).expect("read refreshed shader");
        assert_eq!(refreshed, original);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
