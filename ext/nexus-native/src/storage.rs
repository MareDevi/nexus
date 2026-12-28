use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn env_non_empty(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|v| !v.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
}

#[cfg(target_os = "windows")]
fn user_home_dir() -> PathBuf {
    env_non_empty("USERPROFILE")
        .or_else(|| env_non_empty("HOME"))
        .unwrap_or_else(std::env::temp_dir)
}

#[cfg(not(target_os = "windows"))]
fn user_home_dir() -> PathBuf {
    env_non_empty("HOME").unwrap_or_else(std::env::temp_dir)
}

pub(super) fn resolve_config_dir() -> PathBuf {
    if let Some(xdg) = env_non_empty("XDG_CONFIG_HOME") {
        return xdg.join("nexus");
    }
    #[cfg(target_os = "windows")]
    {
        return env_non_empty("APPDATA")
            .unwrap_or_else(|| user_home_dir().join("AppData").join("Roaming"))
            .join("nexus");
    }
    #[cfg(target_os = "macos")]
    {
        return user_home_dir()
            .join("Library")
            .join("Application Support")
            .join("nexus");
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        user_home_dir().join(".config").join("nexus")
    }
}

pub(super) fn resolve_data_dir() -> PathBuf {
    if let Some(xdg) = env_non_empty("XDG_DATA_HOME") {
        return xdg.join("nexus");
    }
    #[cfg(target_os = "windows")]
    {
        return env_non_empty("LOCALAPPDATA")
            .or_else(|| env_non_empty("APPDATA"))
            .unwrap_or_else(|| user_home_dir().join("AppData").join("Local"))
            .join("nexus");
    }
    #[cfg(target_os = "macos")]
    {
        return user_home_dir()
            .join("Library")
            .join("Application Support")
            .join("nexus");
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        user_home_dir().join(".local").join("share").join("nexus")
    }
}

pub(super) fn resolve_cache_dir() -> PathBuf {
    if let Some(xdg) = env_non_empty("XDG_CACHE_HOME") {
        return xdg.join("nexus");
    }
    #[cfg(target_os = "windows")]
    {
        return env_non_empty("LOCALAPPDATA")
            .unwrap_or_else(|| user_home_dir().join("AppData").join("Local"))
            .join("nexus")
            .join("cache");
    }
    #[cfg(target_os = "macos")]
    {
        return user_home_dir().join("Library").join("Caches").join("nexus");
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        user_home_dir().join(".cache").join("nexus")
    }
}

pub(super) fn ensure_private_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    true
}

pub(super) fn replace_file(tmp: &Path, target: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };

        let src: Vec<u16> = tmp.as_os_str().encode_wide().chain([0]).collect();
        let dst: Vec<u16> = target.as_os_str().encode_wide().chain([0]).collect();
        unsafe {
            MoveFileExW(
                src.as_ptr(),
                dst.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            ) != 0
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(tmp, target).is_ok()
    }
}

pub(super) fn write_private_file(path: &Path, value: &str) -> bool {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let Some(dir) = path.parent() else {
        return false;
    };
    if !ensure_private_dir(dir) {
        return false;
    }
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("{}.{seq}.tmp", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let Ok(mut file) = options.open(&tmp) else {
        return false;
    };
    let synced = file.write_all(value.as_bytes()).is_ok() && file.sync_all().is_ok();
    drop(file);
    let written = synced
        && fs::read_to_string(&tmp).is_ok_and(|data| data == value)
        && replace_file(&tmp, path);
    if !written {
        let _ = fs::remove_file(tmp);
    }
    written
}
