//! Nexus native Rust extension (`nexus-native` nshm).
//! Provides:
//! - `ConfigStore`: XDG config persistence (`~/.config/nexus/config.json`) & custom theme JSON loader
//! - `SecretStore`: Linux Secret Service (`secret-tool`) with `0600` local fallback
//! - `LanDiscovery`: Emby UDP 7359 local network broadcast discovery

use std::collections::HashSet;
use std::fs;
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use nsh_core::prelude::*;

#[native_module("nexus-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<Diagnostics>()
        .module::<DeviceInfo>()
        .module::<ConfigStore>()
        .module::<CacheStore>()
        .module::<SecretStore>()
        .module::<LanDiscovery>();
}

/// Local diagnostics. All file operations run on the diagnostics thread.
#[module]
pub struct Diagnostics;

#[module]
impl Diagnostics {
    /// Enqueue an allowlisted event without waiting for storage.
    pub fn record(event: String) -> bool {
        nexus_diagnostics::record_json(&event)
    }

    /// Enable detailed events for up to fifteen minutes.
    pub fn set_verbose(enabled: bool) -> bool {
        nexus_diagnostics::verbose(enabled);
        true
    }

    /// Query local diagnostic history or prepare a report.
    pub async fn query(filter: String) -> String {
        nexus_diagnostics::query(filter).await
    }

    /// Read a bounded, filtered preview of the host log.
    pub async fn runtime_tail() -> String {
        nexus_diagnostics::set_path(nsh_core::element::log_file());
        nexus_diagnostics::query(r#"{"runtime":true}"#.into()).await
    }
}

/// Host device identity for Emby `MediaBrowser` authorization headers.
#[module]
pub struct DeviceInfo;

#[module]
impl DeviceInfo {
    /// Returns the real host name (e.g. from `/etc/hostname` or `HOSTNAME`),
    /// falling back to `Nexus (<os>)` when unavailable.
    pub fn device_name() -> String {
        resolve_hostname().unwrap_or_else(|| format!("Nexus ({})", std::env::consts::OS))
    }

    /// Derives a stable, machine-scoped device id from `/etc/machine-id` (hashed)
    /// or hostname + OS without exposing raw system identifiers.
    pub fn generate_device_id() -> String {
        let seed = fs::read_to_string("/etc/machine-id")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{}-{}", Self::device_name(), std::env::consts::ARCH));
        format!("nexus-{:016x}", fnv1a_64(seed.as_bytes()))
    }
}

fn resolve_hostname() -> Option<String> {
    if let Ok(raw) = fs::read_to_string("/etc/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    if let Ok(env_host) = std::env::var("HOSTNAME") {
        let trimmed = env_host.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    None
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn resolve_config_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("nexus");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    PathBuf::from(home).join(".config").join("nexus")
}

fn resolve_data_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("nexus");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    PathBuf::from(home).join(".local").join("share").join("nexus")
}

fn resolve_cache_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_CACHE_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg).join("nexus");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
    PathBuf::from(home).join(".cache").join("nexus")
}

/// Persistent XDG cache storage (`~/.cache/nexus/`) for Stale-While-Revalidate snapshots.
#[module]
pub struct CacheStore;

#[module]
impl CacheStore {
    /// Reads a cached JSON payload by key, or returns `""` on miss.
    pub fn read_cache(key: String) -> String {
        read_cache_in_dir(&resolve_cache_dir(), &key).unwrap_or_default()
    }

    /// Atomically writes a JSON cache payload under `key`.
    pub fn write_cache(key: String, json: String) -> bool {
        write_cache_in_dir(&resolve_cache_dir(), &key, &json)
    }
}

fn cache_file_path(dir: &Path, key: &str) -> PathBuf {
    let safe: String = key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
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
    if key.trim().is_empty() || fs::create_dir_all(dir).is_err() {
        return false;
    }
    let target = cache_file_path(dir, key);
    let tmp = target.with_extension("json.tmp");
    if fs::write(&tmp, json.as_bytes()).is_err() {
        return false;
    }
    fs::rename(&tmp, &target).is_ok()
}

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

    /// Writes `~/.config/nexus/config.json`, creating parent directories if needed.
    pub fn write_config(json: String) -> bool {
        let dir = resolve_config_dir();
        if fs::create_dir_all(&dir).is_err() {
            return false;
        }
        let target = dir.join("config.json");
        let tmp = dir.join("config.json.tmp");
        if fs::write(&tmp, json.as_bytes()).is_err() {
            return false;
        }
        fs::rename(&tmp, &target).is_ok()
    }

    /// Reads all `*.json` custom theme files inside `~/.config/nexus/themes/`.
    pub fn list_custom_themes() -> Vec<String> {
        read_theme_files_in_dir(&resolve_config_dir().join("themes"))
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
        if store_via_secret_tool(&key, &value) {
            return true;
        }
        store_in_fallback_file(&resolve_data_dir(), &key, &value)
    }

    /// Reads a saved secret token for `key`, or returns `""` when absent.
    pub fn get_secret(key: String) -> String {
        if key.trim().is_empty() {
            return String::new();
        }
        if let Some(val) = lookup_via_secret_tool(&key) {
            return val;
        }
        read_from_fallback_file(&resolve_data_dir(), &key).unwrap_or_default()
    }

    /// Removes a saved secret token for `key`.
    pub fn delete_secret(key: String) -> bool {
        if key.trim().is_empty() {
            return false;
        }
        let _ = clear_via_secret_tool(&key);
        delete_from_fallback_file(&resolve_data_dir(), &key)
    }
}

fn store_via_secret_tool(key: &str, value: &str) -> bool {
    let Ok(mut child) = Command::new("secret-tool")
        .args(["store", "--label", "Nexus Emby Token", "service", "nexus-emby", "account", key])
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
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    dir.join("secrets").join(format!("{safe_key}.tok"))
}

fn store_in_fallback_file(dir: &Path, key: &str, value: &str) -> bool {
    let path = secret_file_path(dir, key);
    if let Some(parent) = path.parent()
        && fs::create_dir_all(parent).is_err()
    {
        return false;
    }
    if fs::write(&path, value.as_bytes()).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    true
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

/// Emby LAN server discovery via UDP port 7359 broadcast (`"who is EmbyServer?"`).
#[module]
pub struct LanDiscovery;

#[module]
impl LanDiscovery {
    /// Broadcasts an Emby discovery probe and returns a JSON array of raw server JSON objects.
    pub fn discover_emby_servers(timeout_ms: u32) -> String {
        let clamped_ms = timeout_ms.clamp(200, 3000);
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
            return "[]".to_owned();
        };
        if socket.set_broadcast(true).is_err() {
            return "[]".to_owned();
        }
        let _ = socket.set_read_timeout(Some(Duration::from_millis(120)));
        let _ = socket.send_to(b"who is EmbyServer?", "255.255.255.255:7359");

        let deadline = Instant::now() + Duration::from_millis(u64::from(clamped_ms));
        let mut buf = [0u8; 4096];
        let mut raw_packets = Vec::new();

        while Instant::now() < deadline {
            match socket.recv_from(&mut buf) {
                Ok((len, _addr)) => {
                    if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                        raw_packets.push(text.to_owned());
                    }
                }
                Err(_) => continue,
            }
        }

        dedup_discovery_packets(&raw_packets)
    }
}

fn dedup_discovery_packets(packets: &[String]) -> String {
    let mut seen = HashSet::new();
    let mut valid_objects = Vec::new();
    for raw in packets {
        let trimmed = raw.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') && seen.insert(trimmed.to_owned()) {
            valid_objects.push(trimmed);
        }
    }
    format!("[{}]", valid_objects.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_secret_store_round_trips_and_deletes() {
        let temp_dir = std::env::temp_dir().join(format!("nexus-secret-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(store_in_fallback_file(&temp_dir, "emby:home-nas", "tok_12345"));
        assert_eq!(
            read_from_fallback_file(&temp_dir, "emby:home-nas").as_deref(),
            Some("tok_12345")
        );
        assert!(delete_from_fallback_file(&temp_dir, "emby:home-nas"));
        assert_eq!(read_from_fallback_file(&temp_dir, "emby:home-nas"), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn dedup_discovery_packets_filters_invalid_and_duplicates() {
        let packets = vec![
            r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"}"#.to_owned(),
            r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"}"#.to_owned(),
            "not json".to_owned(),
            r#"{"Address":"http://192.168.1.9:8096","Id":"srv2","Name":"Studio"}"#.to_owned(),
        ];
        let joined = dedup_discovery_packets(&packets);
        assert_eq!(
            joined,
            r#"[{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home NAS"},{"Address":"http://192.168.1.9:8096","Id":"srv2","Name":"Studio"}]"#
        );
    }

    #[test]
    fn cache_store_round_trips_atomically() {
        let temp_dir = std::env::temp_dir().join(format!("nexus-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(write_cache_in_dir(&temp_dir, "home:srv-1", r#"{"ok":true}"#));
        assert_eq!(
            read_cache_in_dir(&temp_dir, "home:srv-1").as_deref(),
            Some(r#"{"ok":true}"#)
        );
        assert_eq!(read_cache_in_dir(&temp_dir, "missing"), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }
}
