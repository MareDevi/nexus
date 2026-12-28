use std::fs;
use std::path::{Path, PathBuf};

use nsh_core::prelude::*;

use crate::storage::{replace_file, resolve_cache_dir};

/// Persistent XDG cache storage (`~/.cache/nexus/`) for Stale-While-Revalidate snapshots.
#[module]
pub struct CacheStore;

#[module]
impl CacheStore {
    /// Reads a cached JSON payload by key, or returns `""` on miss.
    pub fn read_cache(key: String) -> String {
        read_cache_in_dir(&resolve_cache_dir(), &key).unwrap_or_default()
    }

    /// Remove only versioned Emby/Jellyfin snapshots under a complete source or user prefix.
    pub fn remove_snapshots(prefix: String) -> bool {
        remove_snapshots_in_dir(&resolve_cache_dir(), &prefix)
    }

    /// Atomically writes a JSON cache payload under `key`.
    pub fn write_cache(key: String, json: String) -> bool {
        write_cache_in_dir(&resolve_cache_dir(), &key, &json)
    }
}

fn remove_snapshots_in_dir(dir: &Path, prefix: &str) -> bool {
    let Some(scope) = prefix
        .strip_prefix("v2-emby-")
        .or_else(|| prefix.strip_prefix("v2-jellyfin-"))
        .and_then(|s| s.strip_suffix('-'))
    else {
        return false;
    };
    if scope.split('-').any(|part| {
        part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    }) {
        return false;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) => return err.kind() == std::io::ErrorKind::NotFound,
    };
    let mut ok = true;
    for entry in entries {
        let Ok(entry) = entry else {
            ok = false;
            continue;
        };
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(prefix) && name.ends_with(".json"))
        {
            ok &= fs::remove_file(entry.path()).is_ok();
        }
    }
    ok
}

fn cache_file_path(dir: &Path, key: &str) -> PathBuf {
    let safe: String = key
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    dir.join(format!("{safe}.json"))
}

fn read_cache_in_dir(dir: &Path, key: &str) -> Option<String> {
    if key.trim().is_empty() {
        return None;
    }
    fs::read_to_string(cache_file_path(dir, key)).ok()
}

fn write_cache_in_dir(dir: &Path, key: &str, json: &str) -> bool {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    if key.trim().is_empty() || fs::create_dir_all(dir).is_err() {
        return false;
    }
    let target = cache_file_path(dir, key);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = target.with_extension(format!("json.{}.{seq}.tmp", std::process::id()));
    if fs::write(&tmp, json.as_bytes()).is_err() {
        let _ = fs::remove_file(&tmp);
        return false;
    }
    if !replace_file(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_snapshots_supports_emby_and_jellyfin_and_rejects_unknown_prefixes() {
        let temp_dir = std::env::temp_dir().join(format!("nexus-snap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(write_cache_in_dir(
            &temp_dir,
            "v2-emby-srv1-u1-home",
            r#"{"ok":1}"#
        ));
        assert!(write_cache_in_dir(
            &temp_dir,
            "v2-jellyfin-srv1-u1-home",
            r#"{"ok":2}"#
        ));
        assert!(write_cache_in_dir(
            &temp_dir,
            "v2-jellyfin-srv2-u1-home",
            r#"{"ok":3}"#
        ));

        assert!(!remove_snapshots_in_dir(&temp_dir, "v2-plex-srv1-"));
        assert!(!remove_snapshots_in_dir(&temp_dir, "v2-jellyfin-srv1"));
        assert!(remove_snapshots_in_dir(&temp_dir, "v2-jellyfin-srv1-"));
        assert_eq!(
            read_cache_in_dir(&temp_dir, "v2-jellyfin-srv1-u1-home"),
            None
        );
        assert!(read_cache_in_dir(&temp_dir, "v2-jellyfin-srv2-u1-home").is_some());
        assert!(read_cache_in_dir(&temp_dir, "v2-emby-srv1-u1-home").is_some());

        assert!(remove_snapshots_in_dir(&temp_dir, "v2-emby-srv1-"));
        assert_eq!(read_cache_in_dir(&temp_dir, "v2-emby-srv1-u1-home"), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn cache_store_round_trips_atomically() {
        let temp_dir =
            std::env::temp_dir().join(format!("nexus-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(write_cache_in_dir(
            &temp_dir,
            "home:srv-1",
            r#"{"ok":true}"#
        ));
        assert_eq!(
            read_cache_in_dir(&temp_dir, "home:srv-1").as_deref(),
            Some(r#"{"ok":true}"#)
        );
        assert_eq!(read_cache_in_dir(&temp_dir, "missing"), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
