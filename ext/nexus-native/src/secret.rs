use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use nsh_core::prelude::*;

use crate::storage::{resolve_data_dir, write_private_file};

// NSH 0.11 links this extension as a normal dependency even in its headless
// runner, so cfg(test) alone would still permit access to the desktop keyring.
fn isolated_secrets() -> bool {
    if let Some(root) = std::env::var_os("NEXUS_TEST_ROOT") {
        let root = PathBuf::from(root);
        assert!(root.is_absolute() && root.join("data").is_dir());
        assert_eq!(resolve_data_dir(), root.join("data/nexus"));
        return true;
    }
    let exe = std::env::current_exe().expect("cannot identify Nexus host");
    let name = exe.file_stem().and_then(|n| n.to_str()).unwrap_or_default();
    assert!(
        !cfg!(test) && !(name.starts_with("nsh-app-") && name.ends_with("-test")),
        "run credential tests via scripts/test-isolated"
    );
    false
}

/// Secure credential storage backed by Linux Secret Service (`secret-tool`),
/// falling back to a `0600`-permissioned local file when no keyring daemon is active.
#[module]
pub struct SecretStore;

#[module]
impl SecretStore {
    /// Saves a secret token under `key` (e.g. `emby:<server-id>`).
    pub fn set_secret(key: String, value: String) -> bool {
        if key.trim().is_empty() {
            return false;
        }
        if !isolated_secrets() && store_via_secret_tool(&key, &value) {
            return delete_from_fallback_file(&resolve_data_dir(), &key);
        }
        store_in_fallback_file(&resolve_data_dir(), &key, &value)
    }

    /// Reads a saved secret token for `key`, or returns `""` when absent.
    pub fn get_secret(key: String) -> String {
        if key.trim().is_empty() {
            return String::new();
        }
        if !isolated_secrets()
            && let Some(val) = lookup_via_secret_tool(&key)
        {
            return val;
        }
        read_from_fallback_file(&resolve_data_dir(), &key).unwrap_or_default()
    }

    /// Report whether this key has a local fallback file.
    pub fn uses_fallback(key: String) -> bool {
        secret_file_path(&resolve_data_dir(), &key).is_file()
    }

    /// Removes a saved secret token for `key`.
    pub fn delete_secret(key: String) -> bool {
        if key.trim().is_empty() {
            return false;
        }
        if !isolated_secrets() {
            if !clear_via_secret_tool(&key) && lookup_via_secret_tool(&key).is_some() {
                return false;
            }
        }
        delete_from_fallback_file(&resolve_data_dir(), &key)
    }
}

fn store_via_secret_tool(key: &str, value: &str) -> bool {
    let Ok(mut child) = Command::new("secret-tool")
        .args([
            "store",
            "--label",
            "Nexus Emby Token",
            "service",
            "nexus-emby",
            "account",
            key,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(value.as_bytes());
    }
    child.wait().map(|s| s.success()).unwrap_or(false)
}

fn lookup_via_secret_tool(key: &str) -> Option<String> {
    let out = Command::new("secret-tool")
        .args(["lookup", "service", "nexus-emby", "account", key])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8(out.stdout).ok()?;
    let trimmed = text.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn clear_via_secret_tool(key: &str) -> bool {
    Command::new("secret-tool")
        .args(["clear", "service", "nexus-emby", "account", key])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn secret_file_path(dir: &Path, key: &str) -> PathBuf {
    let safe_key: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join("secrets").join(format!("{safe_key}.tok"))
}

fn store_in_fallback_file(dir: &Path, key: &str, value: &str) -> bool {
    write_private_file(&secret_file_path(dir, key), value)
}

fn read_from_fallback_file(dir: &Path, key: &str) -> Option<String> {
    let path = secret_file_path(dir, key);
    let content = fs::read_to_string(path).ok()?;
    Some(content.trim_end_matches(['\r', '\n']).to_owned())
}

fn delete_from_fallback_file(dir: &Path, key: &str) -> bool {
    let path = secret_file_path(dir, key);
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_secret_store_round_trips_and_deletes() {
        let temp_dir =
            std::env::temp_dir().join(format!("nexus-secret-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(store_in_fallback_file(
            &temp_dir,
            "emby:home-nas",
            "tok_12345"
        ));
        assert_eq!(
            read_from_fallback_file(&temp_dir, "emby:home-nas").as_deref(),
            Some("tok_12345")
        );
        assert!(delete_from_fallback_file(&temp_dir, "emby:home-nas"));
        assert_eq!(read_from_fallback_file(&temp_dir, "emby:home-nas"), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
