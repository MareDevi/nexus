//! Minimal, zero-bindgen C FFI bindings to `libmpv` (v2) and dynamic GL proc resolution
//! for Wayland (EGL) and X11 (GLX) on Linux.

#![allow(non_camel_case_types, dead_code)]

use std::ffi::{CStr, CString, c_char, c_double, c_int, c_ulong, c_void};
#[cfg(any(target_os = "linux", windows))]
use std::ptr;

pub enum mpv_handle {}
pub enum mpv_render_context {}

pub const MPV_FORMAT_NONE: c_int = 0;
pub const MPV_FORMAT_STRING: c_int = 1;
pub const MPV_FORMAT_FLAG: c_int = 3;
pub const MPV_FORMAT_INT64: c_int = 4;
pub const MPV_FORMAT_DOUBLE: c_int = 5;
pub const MPV_FORMAT_NODE: c_int = 6;
pub const MPV_FORMAT_NODE_ARRAY: c_int = 7;

#[repr(C)]
pub union mpv_node_u {
    pub string: *mut c_char,
    pub flag: c_int,
    pub int64: i64,
    pub double_: c_double,
    pub list: *mut mpv_node_list,
}

#[repr(C)]
pub struct mpv_node {
    pub u: mpv_node_u,
    pub format: c_int,
}

#[repr(C)]
pub struct mpv_node_list {
    pub num: c_int,
    pub values: *mut mpv_node,
    pub keys: *mut *mut c_char,
}

include!(concat!(env!("OUT_DIR"), "/builtin_shaders_embedded.rs"));

pub const MPV_EVENT_NONE: c_int = 0;
pub const MPV_EVENT_SHUTDOWN: c_int = 1;
pub const MPV_EVENT_LOG_MESSAGE: c_int = 2;
pub const MPV_EVENT_START_FILE: c_int = 6;
pub const MPV_EVENT_END_FILE: c_int = 7;
pub const MPV_EVENT_FILE_LOADED: c_int = 8;
pub const MPV_EVENT_IDLE: c_int = 11;
pub const MPV_EVENT_SEEK: c_int = 20;
pub const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;
pub const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

pub const MPV_RENDER_PARAM_INVALID: c_int = 0;
pub const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
pub const MPV_RENDER_PARAM_OPENGL_INIT_PARAMS: c_int = 2;
pub const MPV_RENDER_PARAM_OPENGL_FBO: c_int = 3;
pub const MPV_RENDER_PARAM_FLIP_Y: c_int = 4;

pub const MPV_RENDER_UPDATE_FRAME: u64 = 1 << 0;

pub const GL_FRAMEBUFFER_BINDING: u32 = 0x8CA6;

#[repr(C)]
pub struct mpv_event {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct mpv_event_property {
    pub name: *const c_char,
    pub format: c_int,
    pub data: *mut c_void,
}

#[repr(C)]
pub struct mpv_event_log_message {
    pub prefix: *const c_char,
    pub level: *const c_char,
    pub text: *const c_char,
    pub log_level: c_int,
}

#[repr(C)]
pub struct mpv_event_end_file {
    pub reason: c_int,
    pub error: c_int,
    pub playlist_entry_id: i64,
    pub playlist_insert_id: i64,
    pub playlist_insert_num_entries: c_int,
}

#[repr(C)]
pub struct mpv_render_param {
    pub type_: c_int,
    pub data: *mut c_void,
}

pub type MpvGetProcAddressFn =
    unsafe extern "C" fn(ctx: *mut c_void, name: *const c_char) -> *mut c_void;

pub type MpvRenderUpdateFn = unsafe extern "C" fn(cb_ctx: *mut c_void);

#[repr(C)]
pub struct mpv_opengl_init_params {
    pub get_proc_address: Option<MpvGetProcAddressFn>,
    pub get_proc_address_ctx: *mut c_void,
}

#[repr(C)]
pub struct mpv_opengl_fbo {
    pub fbo: c_int,
    pub w: c_int,
    pub h: c_int,
    pub internal_format: c_int,
}

#[cfg(any(target_os = "linux", windows))]
#[cfg_attr(windows, link(name = "libmpv-2", kind = "raw-dylib"))]
unsafe extern "C" {
    pub fn mpv_client_api_version() -> c_ulong;
    pub fn mpv_error_string(error: c_int) -> *const c_char;
    pub fn mpv_free(data: *mut c_void);
    pub fn mpv_create() -> *mut mpv_handle;
    pub fn mpv_initialize(ctx: *mut mpv_handle) -> c_int;
    pub fn mpv_terminate_destroy(ctx: *mut mpv_handle);
    pub fn mpv_set_option_string(
        ctx: *mut mpv_handle,
        name: *const c_char,
        data: *const c_char,
    ) -> c_int;
    pub fn mpv_set_property_string(
        ctx: *mut mpv_handle,
        name: *const c_char,
        data: *const c_char,
    ) -> c_int;
    pub fn mpv_set_property(
        ctx: *mut mpv_handle,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    pub fn mpv_load_config_file(ctx: *mut mpv_handle, filename: *const c_char) -> c_int;
    pub fn mpv_get_property_string(ctx: *mut mpv_handle, name: *const c_char) -> *mut c_char;
    pub fn mpv_get_property(
        ctx: *mut mpv_handle,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    pub fn mpv_free_node_contents(node: *mut mpv_node);
    pub fn mpv_command(ctx: *mut mpv_handle, args: *const *const c_char) -> c_int;
    pub fn mpv_command_async(
        ctx: *mut mpv_handle,
        reply_userdata: u64,
        args: *const *const c_char,
    ) -> c_int;
    pub fn mpv_observe_property(
        mpv: *mut mpv_handle,
        reply_userdata: u64,
        name: *const c_char,
        format: c_int,
    ) -> c_int;
    pub fn mpv_wait_event(ctx: *mut mpv_handle, timeout: c_double) -> *mut mpv_event;
    pub fn mpv_wakeup(ctx: *mut mpv_handle);
    pub fn mpv_request_log_messages(ctx: *mut mpv_handle, min_level: *const c_char) -> c_int;

    pub fn mpv_render_context_create(
        res: *mut *mut mpv_render_context,
        mpv: *mut mpv_handle,
        params: *mut mpv_render_param,
    ) -> c_int;
    pub fn mpv_render_context_set_update_callback(
        ctx: *mut mpv_render_context,
        callback: Option<MpvRenderUpdateFn>,
        callback_ctx: *mut c_void,
    );
    pub fn mpv_render_context_update(ctx: *mut mpv_render_context) -> u64;
    pub fn mpv_render_context_render(
        ctx: *mut mpv_render_context,
        params: *mut mpv_render_param,
    ) -> c_int;
    pub fn mpv_render_context_free(ctx: *mut mpv_render_context);
}

#[cfg(target_os = "linux")]
unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn setlocale(category: c_int, locale: *const c_char) -> *const c_char;
}

#[cfg(target_os = "linux")]
const LC_NUMERIC: c_int = 1;

#[cfg(target_os = "linux")]
const RTLD_LAZY: c_int = 0x0001;
#[cfg(target_os = "linux")]
const RTLD_LOCAL: c_int = 0x0000;
#[cfg(target_os = "linux")]
const RTLD_DEFAULT: *mut c_void = ptr::null_mut();

/// Resets `LC_NUMERIC` to `"C"` as required by `libmpv` before `mpv_create()`.
/// GTK4 initializes the process locale from the environment, which causes
/// `mpv_create()` to return `NULL` under non-C numeric locales.
#[cfg(target_os = "linux")]
pub fn ensure_c_numeric_locale() {
    // SAFETY: Setting `LC_NUMERIC` to `"C"` on the main thread before `mpv_create()`
    // is explicitly required by libmpv.
    unsafe {
        setlocale(LC_NUMERIC, c"C".as_ptr());
    }
}

/// Formats the packed `mpv_client_api_version()` integer (`(major << 16) | minor`) as `"major.minor"`.
pub fn format_api_version(raw: u64) -> String {
    let major = raw >> 16;
    let minor = raw & 0xffff;
    format!("{major}.{minor}")
}

/// Returns the linked `libmpv` client API version string.
#[cfg(any(target_os = "linux", windows))]
pub fn client_api_version_string() -> String {
    // SAFETY: `mpv_client_api_version` is a pure function with no preconditions.
    let raw = unsafe { mpv_client_api_version() } as u64;
    format_api_version(raw)
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn client_api_version_string() -> String {
    "unsupported".to_owned()
}

/// Converts a libmpv error code into a human-readable string.
#[cfg(any(target_os = "linux", windows))]
pub fn error_message(code: c_int) -> String {
    // SAFETY: `mpv_error_string` always returns a valid static C string.
    unsafe {
        let ptr = mpv_error_string(code);
        if ptr.is_null() {
            format!("mpv error {code}")
        } else {
            CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    }
}

/// Safe helper for `mpv_set_option_string`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn set_option_str(handle: *mut mpv_handle, name: &str, value: &str) -> Result<(), String> {
    let c_name = CString::new(name).map_err(|_| format!("invalid option name: {name}"))?;
    let c_val = CString::new(value).map_err(|_| format!("invalid option value for {name}"))?;
    let rc = unsafe { mpv_set_option_string(handle, c_name.as_ptr(), c_val.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv option `{name}` failed: {}", error_message(rc)))
    } else {
        Ok(())
    }
}

/// Safe helper for `mpv_load_config_file`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn load_config_file(handle: *mut mpv_handle, path: &std::path::Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    let c_path = CString::new(raw.as_ref()).map_err(|_| format!("invalid config path: {raw}"))?;
    let rc = unsafe { mpv_load_config_file(handle, c_path.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv config load failed: {}", error_message(rc)))
    } else {
        Ok(())
    }
}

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
pub fn materialize_embedded_shaders_to(target_dir: &std::path::Path) -> Result<std::path::PathBuf, String> {
    materialize_shaders(target_dir, EMBEDDED_BUILTIN_SHADERS)
}

fn materialize_shaders(
    target_dir: &std::path::Path,
    shaders: &[(&str, &[u8])],
) -> Result<std::path::PathBuf, String> {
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
            let tmp = target_dir.join(format!(".{name}.{}.tmp", std::process::id()));
            std::fs::write(&tmp, bytes)
                .map_err(|e| format!("failed to write shader {name}: {e}"))?;
            std::fs::rename(&tmp, &dest)
                .map_err(|e| format!("failed to commit shader {name}: {e}"))?;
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
        .join("nexus/shaders/builtin")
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
/// the embedded shaders into `$XDG_DATA_HOME/nexus/shaders/builtin`.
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
fn prepare_d3d11_shaders(paths: &mut [std::path::PathBuf], cache: &std::path::Path) -> Result<(), String> {
    for path in paths {
        let Some(name @ ("ArtCNN_C4F16.glsl" | "ArtCNN_C4F32.glsl")) =
            path.file_name().and_then(|n| n.to_str())
        else {
            continue;
        };
        let source = std::fs::read_to_string(&*path)
            .map_err(|e| format!("failed to read {name}: {e}"))?;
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
        c_strings.push(
            CString::new(s.as_ref()).map_err(|_| format!("invalid shader path: {s}"))?,
        );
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

/// Sets `http-header-fields` as a libmpv string array (`MPV_FORMAT_NODE_ARRAY`) so
/// header values containing commas (such as `Authorization: MediaBrowser Client=..., Token=...`)
/// are preserved intact instead of split by mpv's string-list parser.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn set_http_header_fields(
    handle: *mut mpv_handle,
    headers: &[(String, String)],
) -> Result<(), String> {
    let entries = format_mpv_http_header_entries(headers);
    if entries.is_empty() {
        return Ok(());
    }
    let c_prop = CString::new("http-header-fields").unwrap();
    let mut c_strings = Vec::with_capacity(entries.len());
    for entry in &entries {
        c_strings.push(
            CString::new(entry.as_str())
                .map_err(|_| "invalid NUL byte in http-header-fields".to_owned())?,
        );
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
        values: nodes.as_mut_ptr(),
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
        Err(format!(
            "mpv property `http-header-fields` failed: {}",
            error_message(rc)
        ))
    } else {
        Ok(())
    }
}

/// Safe helper for `mpv_set_property_string`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn set_property_str(handle: *mut mpv_handle, name: &str, value: &str) -> Result<(), String> {
    let c_name = CString::new(name).map_err(|_| format!("invalid property name: {name}"))?;
    let c_val = CString::new(value).map_err(|_| format!("invalid property value for {name}"))?;
    let rc = unsafe { mpv_set_property_string(handle, c_name.as_ptr(), c_val.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv property `{name}` failed: {}", error_message(rc)))
    } else {
        Ok(())
    }
}

/// Safe helper for `mpv_get_property_string`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn get_property_str(handle: *mut mpv_handle, name: &str) -> Option<String> {
    let c_name = CString::new(name).ok()?;
    let raw = unsafe { mpv_get_property_string(handle, c_name.as_ptr()) };
    if raw.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
    unsafe { mpv_free(raw.cast()) };
    Some(text)
}

/// Safe helper for `mpv_command` with string arguments.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn run_command(handle: *mut mpv_handle, args: &[&str]) -> Result<(), String> {
    let mut c_strings = Vec::with_capacity(args.len());
    for arg in args {
        c_strings.push(CString::new(*arg).map_err(|_| format!("invalid command arg: {arg}"))?);
    }
    let mut ptrs: Vec<*const c_char> = c_strings.iter().map(|s| s.as_ptr()).collect();
    ptrs.push(ptr::null());
    let rc = unsafe { mpv_command(handle, ptrs.as_ptr()) };
    if rc < 0 {
        Err(format!(
            "mpv command `{}` failed: {}",
            args.first().copied().unwrap_or_default(),
            error_message(rc)
        ))
    } else {
        Ok(())
    }
}

/// Safe helper for `mpv_request_log_messages`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn request_log_messages(handle: *mut mpv_handle, min_level: &str) {
    if let Ok(c_lvl) = CString::new(min_level) {
        unsafe {
            mpv_request_log_messages(handle, c_lvl.as_ptr());
        }
    }
}

/// Safe helper for `mpv_observe_property`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn observe_property(handle: *mut mpv_handle, id: u64, name: &str, format: c_int) {
    if let Ok(c_name) = CString::new(name) {
        unsafe {
            mpv_observe_property(handle, id, c_name.as_ptr(), format);
        }
    }
}

/// Resolves OpenGL function pointers dynamically via EGL (Wayland) or GLX (X11),
/// falling back to `dlsym(RTLD_DEFAULT, name)`.
#[cfg(target_os = "linux")]
pub struct GlProcResolver {
    egl_get_proc: Option<unsafe extern "C" fn(*const c_char) -> *mut c_void>,
    glx_get_proc: Option<unsafe extern "C" fn(*const c_char) -> *mut c_void>,
    gl_get_integerv: Option<unsafe extern "C" fn(u32, *mut c_int)>,
}

#[cfg(target_os = "linux")]
impl GlProcResolver {
    pub fn new() -> Self {
        let egl_get_proc = unsafe {
            load_symbol_from_libs(&["libEGL.so.1", "libEGL.so"], "eglGetProcAddress")
                .map(|p| std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*const c_char) -> *mut c_void>(p))
        };
        let glx_get_proc = unsafe {
            load_symbol_from_libs(&["libGL.so.1", "libGL.so"], "glXGetProcAddressARB")
                .or_else(|| load_symbol_from_libs(&["libGL.so.1", "libGL.so"], "glXGetProcAddress"))
                .map(|p| std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*const c_char) -> *mut c_void>(p))
        };

        let mut resolver = Self {
            egl_get_proc,
            glx_get_proc,
            gl_get_integerv: None,
        };
        let gl_get_int_name = CString::new("glGetIntegerv").unwrap();
        let gl_get_int_ptr = unsafe { resolver.resolve(gl_get_int_name.as_ptr()) };
        if !gl_get_int_ptr.is_null() {
            resolver.gl_get_integerv = Some(unsafe {
                std::mem::transmute::<*mut c_void, unsafe extern "C" fn(u32, *mut c_int)>(
                    gl_get_int_ptr,
                )
            });
        }
        resolver
    }

    pub unsafe fn resolve(&self, name: *const c_char) -> *mut c_void {
        if let Some(f) = self.egl_get_proc {
            let p = unsafe { f(name) };
            if !p.is_null() {
                return p;
            }
        }
        if let Some(f) = self.glx_get_proc {
            let p = unsafe { f(name) };
            if !p.is_null() {
                return p;
            }
        }
        unsafe { dlsym(RTLD_DEFAULT, name) }
    }

    pub fn current_fbo(&self) -> c_int {
        let mut fbo: c_int = 0;
        if let Some(get_int) = self.gl_get_integerv {
            unsafe { get_int(GL_FRAMEBUFFER_BINDING, &mut fbo) };
        }
        fbo
    }
}

#[cfg(target_os = "linux")]
unsafe fn load_symbol_from_libs(libs: &[&str], symbol: &str) -> Option<*mut c_void> {
    let c_sym = CString::new(symbol).ok()?;
    for lib in libs {
        let Ok(c_lib) = CString::new(*lib) else {
            continue;
        };
        let handle = unsafe { dlopen(c_lib.as_ptr(), RTLD_LAZY | RTLD_LOCAL) };
        if handle.is_null() {
            continue;
        }
        let ptr = unsafe { dlsym(handle, c_sym.as_ptr()) };
        if !ptr.is_null() {
            return Some(ptr);
        }
    }
    None
}

/// Callback passed to `mpv_opengl_init_params.get_proc_address`.
#[cfg(target_os = "linux")]
pub unsafe extern "C" fn mpv_gl_get_proc_address(
    ctx: *mut c_void,
    name: *const c_char,
) -> *mut c_void {
    if ctx.is_null() || name.is_null() {
        return ptr::null_mut();
    }
    let resolver = unsafe { &*(ctx as *const GlProcResolver) };
    unsafe { resolver.resolve(name) }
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
pub fn format_mpv_http_headers(headers: &[(String, String)]) -> String {
    format_mpv_http_header_entries(headers).join(",")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_packed_api_version() {
        assert_eq!(format_api_version((2 << 16) | 6), "2.6");
        assert_eq!(format_api_version((2 << 16) | 3), "2.3");
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn libmpv_preserves_commas_in_jellyfin_authorization_header() {
        unsafe {
            let handle = mpv_create();
            assert!(!handle.is_null());
            let _ = set_property_str(handle, "vo", "null");
            let _ = set_property_str(handle, "ao", "null");
            assert!(mpv_initialize(handle) >= 0);

            let auth_val = r#"MediaBrowser Client="Nexus", Device="Arch", DeviceId="dev-1", Version="1.0.0", Token="tok-123""#;
            let headers = vec![("Authorization".to_owned(), auth_val.to_owned())];
            set_http_header_fields(handle, &headers).expect("set_http_header_fields");

            let c_prop = CString::new("http-header-fields").unwrap();
            let mut node = mpv_node {
                u: mpv_node_u { int64: 0 },
                format: 0,
            };
            let rc = mpv_get_property(
                handle,
                c_prop.as_ptr(),
                MPV_FORMAT_NODE,
                (&mut node as *mut mpv_node).cast(),
            );
            assert!(rc >= 0, "mpv_get_property failed: {rc}");
            assert_eq!(node.format, MPV_FORMAT_NODE_ARRAY);
            let list = &*node.u.list;
            assert_eq!(list.num, 1);
            let first_node = &*list.values;
            assert_eq!(first_node.format, MPV_FORMAT_STRING);
            let first = CStr::from_ptr(first_node.u.string).to_string_lossy().into_owned();
            mpv_free_node_contents(&mut node);
            mpv_terminate_destroy(handle);

            assert_eq!(first, format!("Authorization: {auth_val}"));
        }
    }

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
        assert_eq!(paths.mpv_conf, std::path::PathBuf::from("/home/u/.config/mpv/mpv.conf"));
        assert_eq!(paths.input_conf, std::path::PathBuf::from("/home/u/.config/mpv/input.conf"));
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn linked_libmpv_reports_valid_api_version() {
        let ver = client_api_version_string();
        assert!(ver.starts_with("2."), "unexpected libmpv version: {ver}");
    }

    #[cfg(any(target_os = "linux", windows))]
    #[test]
    fn libmpv_loads_input_conf_and_executes_keypress_while_keeping_vo_libmpv() {
        use std::fs;

        let temp_dir = std::env::temp_dir().join(format!("nexus-mpv-input-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).unwrap();
        // mpv.conf intentionally sets vo=gpu-next to ensure our vo=libmpv wins
        fs::write(temp_dir.join("mpv.conf"), "vo=gpu-next\nvolume=77\n").unwrap();
        fs::write(
            temp_dir.join("input.conf"),
            "CTRL+1 no-osd set volume 63\n",
        )
        .unwrap();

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
            assert_eq!(get_property_str(handle, "input-default-bindings").as_deref(), Some("yes"));
            assert_eq!(get_property_str(handle, "input-vo-keyboard").as_deref(), Some("no"));
            // volume=77 from mpv.conf should be applied
            let vol_before = get_property_str(handle, "volume").unwrap_or_default();
            assert!(vol_before.starts_with("77"), "expected volume 77 from mpv.conf, got {vol_before}");

            // keypress Ctrl+1 should execute CTRL+1 binding from input.conf
            run_command(handle, &["keypress", "Ctrl+1"]).expect("keypress failed");
            // Pump event queue briefly so mpv processes the queued input command
            for _ in 0..5 {
                let _ = mpv_wait_event(handle, 0.02);
            }
            let vol_after = get_property_str(handle, "volume").unwrap_or_default();
            assert!(vol_after.starts_with("63"), "expected volume 63 after Ctrl+1, got {vol_after}");

            mpv_terminate_destroy(handle);
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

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
        let temp_dir = std::env::temp_dir().join(format!("nexus-shaders-mat-{}", std::process::id()));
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
            let outside = std::env::temp_dir().join(format!("nexus-outside-{}.glsl", std::process::id()));
            std::fs::write(&outside, b"// outside").unwrap();
            let symlink_target = dir.join("CfL_Prediction.glsl");
            let _ = std::fs::remove_file(&symlink_target);
            std::os::unix::fs::symlink(&outside, &symlink_target).unwrap();
            let escape_res = resolve_builtin_shader_paths(&dir, &["CfL_Prediction.glsl".to_owned()]);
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

            assert_eq!(get_property_str(handle, "scale").as_deref(), Some("ewa_lanczos"));
            assert_eq!(get_property_str(handle, "linear-downscaling").as_deref(), Some("no"));
            assert_eq!(get_property_str(handle, "deband").as_deref(), Some("yes"));

            let applied = apply_builtin_shaders(
                handle,
                &dir,
                &["CfL_Prediction.glsl".to_owned(), "SSimDownscaler.glsl".to_owned()],
            )
            .expect("apply_builtin_shaders should succeed");
            assert!(applied.contains("CfL_Prediction.glsl"), "got: {applied}");
            assert!(applied.contains("SSimDownscaler.glsl"), "got: {applied}");

            let cleared = apply_builtin_shaders(handle, &dir, &[])
                .expect("clearing shaders should succeed");
            assert!(cleared.is_empty(), "expected empty glsl-shaders after clr, got: {cleared}");

            mpv_terminate_destroy(handle);
        }
    }

    #[cfg(windows)]
    #[test]
    fn d3d11_artcnn_uses_fp32_and_only_reduces_final_luma() {
        let dir = std::env::temp_dir().join(format!("nexus-artcnn-{}", std::process::id()));
        materialize_embedded_shaders_to(&dir).unwrap();
        let files = ["ArtCNN_C4F16.glsl", "ArtCNN_C4F32.glsl", "CfL_Prediction.glsl"].map(String::from);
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
