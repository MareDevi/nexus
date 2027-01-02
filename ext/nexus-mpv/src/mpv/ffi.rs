//! Minimal, zero-bindgen C FFI bindings to `libmpv` (v2) and dynamic GL proc resolution
//! for Wayland (EGL) and X11 (GLX) on Linux.

#![allow(non_camel_case_types, dead_code)]

use std::ffi::{CStr, CString, c_char, c_double, c_int, c_ulong, c_void};
#[cfg(any(target_os = "linux", windows))]
use std::ptr;

#[cfg(any(target_os = "linux", windows))]
use super::config::format_mpv_http_header_entries;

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
    fn mpv_render_context_get_info(ctx: *mut mpv_render_context, param: mpv_render_param) -> c_int;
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
pub unsafe fn set_option_str(
    handle: *mut mpv_handle,
    name: &str,
    value: &str,
) -> Result<(), String> {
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
pub unsafe fn load_config_file(
    handle: *mut mpv_handle,
    path: &std::path::Path,
) -> Result<(), String> {
    let raw = path.to_string_lossy();
    let c_path = CString::new(raw.as_ref()).map_err(|_| format!("invalid config path: {raw}"))?;
    let rc = unsafe { mpv_load_config_file(handle, c_path.as_ptr()) };
    if rc < 0 {
        Err(format!("mpv config load failed: {}", error_message(rc)))
    } else {
        Ok(())
    }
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
pub unsafe fn set_property_str(
    handle: *mut mpv_handle,
    name: &str,
    value: &str,
) -> Result<(), String> {
    let c_name = CString::new(name).map_err(|_| format!("invalid property name: {name}"))?;
    let c_val = CString::new(value).map_err(|_| format!("invalid property value for {name}"))?;
    let rc = unsafe { mpv_set_property_string(handle, c_name.as_ptr(), c_val.as_ptr()) };
    if rc < 0 {
        Err(format!(
            "mpv property `{name}` failed: {}",
            error_message(rc)
        ))
    } else {
        Ok(())
    }
}

/// render.h NEXT_FRAME_INFO distinguishes a real present from a size-only repaint.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn has_next_frame(ctx: *mut mpv_render_context) -> bool {
    #[repr(C)]
    #[derive(Default)]
    struct FrameInfo {
        flags: u64,
        target_time: i64,
    }
    let mut info = FrameInfo::default();
    let param = mpv_render_param {
        type_: 11,
        data: std::ptr::from_mut(&mut info).cast(),
    };
    unsafe { mpv_render_context_get_info(ctx, param) >= 0 && info.flags & 1 != 0 }
}

/// Safe helper for `mpv_get_property_string`.
#[cfg(any(target_os = "linux", windows))]
pub unsafe fn get_property_str(handle: *mut mpv_handle, name: &str) -> Option<String> {
    let c_name = CString::new(name).ok()?;
    let raw = unsafe { mpv_get_property_string(handle, c_name.as_ptr()) };
    if raw.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(raw) }
        .to_string_lossy()
        .into_owned();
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
                .map(|p| {
                    std::mem::transmute::<
                        *mut c_void,
                        unsafe extern "C" fn(*const c_char) -> *mut c_void,
                    >(p)
                })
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
    fn linked_libmpv_reports_valid_api_version() {
        let ver = client_api_version_string();
        assert!(ver.starts_with("2."), "unexpected libmpv version: {ver}");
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
            let first = CStr::from_ptr(first_node.u.string)
                .to_string_lossy()
                .into_owned();
            mpv_free_node_contents(&mut node);
            mpv_terminate_destroy(handle);

            assert_eq!(first, format!("Authorization: {auth_val}"));
        }
    }
}
