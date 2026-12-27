use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use nsh_core::prelude::*;

use crate::blocking::run_on_thread;
use crate::storage::{resolve_config_dir, write_private_file};

/// Platform directories, custom theme files, and native directory chooser.
#[module]
pub struct ConfigStore;

#[module]
impl ConfigStore {
    /// Returns the resolved Nexus config directory path.
    pub fn config_dir() -> String {
        resolve_config_dir().to_string_lossy().into_owned()
    }

    pub fn read_config() -> String {
        let path = resolve_config_dir().join("config.json");
        fs::read_to_string(path).unwrap_or_default()
    }

    pub fn read_profile() -> String {
        match fs::read_to_string(resolve_config_dir().join("config-v2.json")) {
            Ok(raw) if !raw.trim().is_empty() => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            _ => "null".to_owned(),
        }
    }

    pub fn write_profile(json: String) -> bool {
        write_private_file(&resolve_config_dir().join("config-v2.json"), &json)
    }

    /// Reads all `*.json` custom theme files inside `<config_dir>/themes/`.
    pub fn list_custom_themes() -> Vec<String> {
        read_theme_files_in_dir(&resolve_config_dir().join("themes"))
    }

    /// Returns the standard platform MPV config directory.
    pub fn default_mpv_config_dir() -> String {
        resolve_default_mpv_dir().to_string_lossy().into_owned()
    }

    /// Returns whether the given filesystem path exists and is a directory.
    pub fn is_directory(path: String) -> bool {
        let trimmed = path.trim();
        !trimmed.is_empty() && Path::new(trimmed).is_dir()
    }

    /// Opens a native directory chooser dialog and returns the selected path, or `""` on cancel.
    pub async fn pick_directory(title: String, initial_dir: String) -> String {
        run_on_thread(move || pick_directory_sync(&title, &initial_dir)).await
    }
}

fn resolve_default_mpv_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA")
            && !appdata.trim().is_empty()
        {
            return PathBuf::from(appdata).join("mpv");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("mpv");
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| std::env::temp_dir().to_string_lossy().into_owned());
    PathBuf::from(home).join(".config").join("mpv")
}

#[cfg(any(target_os = "linux", test))]
fn format_zenity_initial_dir(initial_dir: &str) -> Option<String> {
    let trimmed = initial_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    let target = if path.is_dir() {
        path
    } else if let Some(parent) = path.parent().filter(|p| p.is_dir()) {
        parent
    } else {
        return None;
    };
    let mut s = target.to_string_lossy().into_owned();
    if !s.ends_with('/') {
        s.push('/');
    }
    Some(s)
}

#[cfg(target_os = "linux")]
fn pick_directory_sync(title: &str, initial_dir: &str) -> String {
    let clean_title = title.trim();
    let prefer_kde = std::env::var("XDG_CURRENT_DESKTOP")
        .map(|v| v.to_ascii_lowercase().contains("kde"))
        .unwrap_or(false);

    let try_kdialog = || -> Option<String> {
        let mut cmd = Command::new("kdialog");
        if !clean_title.is_empty() {
            cmd.arg("--title").arg(clean_title);
        }
        cmd.arg("--getexistingdirectory");
        if let Some(dir) = format_zenity_initial_dir(initial_dir) {
            cmd.arg(dir);
        }
        let out = cmd.output().ok()?;
        if !out.status.success() {
            return Some(String::new());
        }
        Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    };

    let try_zenity = || -> Option<String> {
        let mut cmd = Command::new("zenity");
        cmd.args(["--file-selection", "--directory"]);
        if !clean_title.is_empty() {
            cmd.arg("--title").arg(clean_title);
        }
        if let Some(dir) = format_zenity_initial_dir(initial_dir) {
            cmd.arg(format!("--filename={dir}"));
        }
        let out = cmd.output().ok()?;
        if !out.status.success() {
            return Some(String::new());
        }
        Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
    };

    if prefer_kde {
        try_kdialog().or_else(try_zenity).unwrap_or_default()
    } else {
        try_zenity().or_else(try_kdialog).unwrap_or_default()
    }
}

#[cfg(target_os = "macos")]
fn pick_directory_sync(title: &str, initial_dir: &str) -> String {
    let mut script = String::from("POSIX path of (choose folder");
    let clean_title = title.trim().replace('"', "\\\"");
    if !clean_title.is_empty() {
        script.push_str(&format!(" with prompt \"{clean_title}\""));
    }
    let trimmed = initial_dir.trim();
    if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
        let escaped = trimmed.replace('"', "\\\"");
        script.push_str(&format!(" default location POSIX file \"{escaped}\""));
    }
    script.push(')');
    let Ok(out) = Command::new("osascript").args(["-e", &script]).output() else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[cfg(target_os = "windows")]
fn pick_directory_sync(title: &str, initial_dir: &str) -> String {
    let clean_title = title.trim().replace('\'', "''");
    let trimmed = initial_dir.trim().replace('\'', "''");
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms; \
         $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
         $d.Description = '{clean_title}'; \
         if ('{trimmed}' -and (Test-Path '{trimmed}')) {{ $d.SelectedPath = '{trimmed}' }}; \
         if ($d.ShowDialog() -eq 'OK') {{ Write-Output $d.SelectedPath }}"
    );
    let Ok(out) = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .output()
    else {
        return String::new();
    };
    if !out.status.success() {
        return String::new();
    }
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn pick_directory_sync(_title: &str, _initial_dir: &str) -> String {
    String::new()
}

fn read_theme_files_in_dir(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("json")
            && let Ok(content) = fs::read_to_string(&path)
        {
            files.push(content);
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zenity_initial_dir_appends_trailing_slash_for_existing_dir() {
        let temp_dir =
            std::env::temp_dir().join(format!("nexus-pickdir-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&temp_dir);

        let formatted = format_zenity_initial_dir(&temp_dir.to_string_lossy()).unwrap();
        assert!(formatted.ends_with('/'));
        assert!(formatted.starts_with(&temp_dir.to_string_lossy().to_string()));
        assert_eq!(format_zenity_initial_dir(""), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
