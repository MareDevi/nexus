use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use nsh_core::prelude::*;

use crate::blocking::run_on_thread;
use crate::storage::{resolve_config_dir, write_private_file};

/// Application configuration & custom theme directory storage.
#[module]
pub struct ConfigStore;

#[module]
impl ConfigStore {
    /// Returns the resolved Nexus config directory path (`~/.config/nexus`).
    pub fn config_dir() -> String {
        resolve_config_dir().to_string_lossy().into_owned()
    }

    /// Reads `~/.config/nexus/config.json`, or returns `""` if not created yet.
    pub fn read_config() -> String {
        let path = resolve_config_dir().join("config.json");
        fs::read_to_string(path).unwrap_or_default()
    }

    /// Read the committed v2 profile, returning an empty string only before migration.
    pub fn read_profile() -> String {
        match fs::read_to_string(resolve_config_dir().join("config-v2.json")) {
            Ok(raw) if !raw.trim().is_empty() => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            _ => "null".to_owned(),
        }
    }

    /// Verify a private temporary profile before replacing the active version.
    pub fn write_profile(json: String) -> bool {
        write_private_file(&resolve_config_dir().join("config-v2.json"), &json)
    }

    /// Reads all `*.json` custom theme files inside `~/.config/nexus/themes/`.
    pub fn list_custom_themes() -> Vec<String> {
        read_theme_files_in_dir(&resolve_config_dir().join("themes"))
    }

    /// Returns the standard Linux MPV config directory (`~/.config/mpv` or `$XDG_CONFIG_HOME/mpv`).
    pub fn default_mpv_config_dir() -> String {
        resolve_default_mpv_dir().to_string_lossy().into_owned()
    }

    /// Returns whether the given filesystem path exists and is a directory.
    pub fn is_directory(path: String) -> bool {
        let trimmed = path.trim();
        !trimmed.is_empty() && Path::new(trimmed).is_dir()
    }

    /// Opens the Linux native directory chooser dialog and returns the selected path, or `""` on cancel.
    pub async fn pick_directory(title: String, initial_dir: String) -> String {
        run_on_thread(move || pick_directory_sync(&title, &initial_dir)).await
    }
}

fn resolve_default_mpv_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("mpv");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    PathBuf::from(home).join(".config").join("mpv")
}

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
