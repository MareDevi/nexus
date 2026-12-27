//! Nexus native Rust extension (`nexus-native` nshm).
//! Provides:
//! - `ConfigStore`: XDG config persistence (`~/.config/nexus/config.json`) & custom theme JSON loader
//! - `SecretStore`: Linux Secret Service (`secret-tool`) with `0600` local fallback
//! - `LanDiscovery`: Emby UDP 7359 local network broadcast discovery

use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::io::{Read, Write};
use std::net::{TcpListener, UdpSocket};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::thread;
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
        .module::<LanDiscovery>()
        .module::<OAuthCallback>();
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
    if scope
        .split('-')
        .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    {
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
        if !isolated_secrets() && let Some(val) = lookup_via_secret_tool(&key) {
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

fn write_private_file(path: &Path, value: &str) -> bool {
    let Some(dir) = path.parent() else { return false };
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let Ok(mut file) = options.open(&tmp) else { return false };
    let written = file.write_all(value.as_bytes()).is_ok()
        && file.sync_all().is_ok()
        && fs::read_to_string(&tmp).is_ok_and(|data| data == value)
        && fs::rename(&tmp, path).is_ok();
    if !written {
        let _ = fs::remove_file(tmp);
    }
    written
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

/// Emby & Jellyfin LAN server discovery via UDP port 7359 broadcast.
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

    /// Broadcasts both Emby (`"who is EmbyServer?"`) and Jellyfin (`"who is JellyfinServer?"`)
    /// discovery probes over separate UDP sockets on port 7359, tagging each response with
    /// `"Kind": "emby"` or `"Kind": "jellyfin"`.
    pub fn discover_media_servers(timeout_ms: u32) -> String {
        let clamped_ms = timeout_ms.clamp(200, 3000);
        let probes: [(&str, &[u8]); 2] = [
            ("emby", b"who is EmbyServer?"),
            ("jellyfin", b"who is JellyfinServer?"),
        ];
        let mut sockets: Vec<(&str, UdpSocket)> = Vec::new();
        for (kind, payload) in probes {
            if let Ok(sock) = UdpSocket::bind("0.0.0.0:0")
                && sock.set_broadcast(true).is_ok()
                && sock.set_nonblocking(true).is_ok()
                && sock.send_to(payload, "255.255.255.255:7359").is_ok()
            {
                sockets.push((kind, sock));
            }
        }
        if sockets.is_empty() {
            return "[]".to_owned();
        }

        const MAX_DISCOVERY_PACKETS: usize = 128;
        let deadline = Instant::now() + Duration::from_millis(u64::from(clamped_ms));
        let mut buf = [0u8; 4096];
        let mut tagged_packets: Vec<(&str, String)> = Vec::new();

        while Instant::now() < deadline && tagged_packets.len() < MAX_DISCOVERY_PACKETS {
            let mut got_any = false;
            for (kind, sock) in &sockets {
                while tagged_packets.len() < MAX_DISCOVERY_PACKETS {
                    match sock.recv_from(&mut buf) {
                        Ok((len, _addr)) => {
                            got_any = true;
                            if let Ok(text) = std::str::from_utf8(&buf[..len]) {
                                tagged_packets.push((*kind, text.to_owned()));
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            if !got_any {
                std::thread::sleep(Duration::from_millis(15));
            }
        }

        dedup_tagged_discovery_packets(&tagged_packets)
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

fn dedup_tagged_discovery_packets(packets: &[(&str, String)]) -> String {
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut out: Vec<serde_json::Value> = Vec::new();
    for (kind, raw) in packets {
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(raw.trim()) else {
            continue;
        };
        let Some(obj) = val.as_object_mut() else {
            continue;
        };
        let id = obj
            .get("Id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let address = obj
            .get("Address")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if id.is_empty() || address.is_empty() {
            continue;
        }
        if !seen.insert(((*kind).to_owned(), id.to_owned())) {
            continue;
        }
        obj.insert(
            "Kind".to_owned(),
            serde_json::Value::String((*kind).to_owned()),
        );
        out.push(val);
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "[]".to_owned())
}

static OAUTH_LISTENER: Mutex<Option<(String, TcpListener)>> = Mutex::new(None);

/// Localhost OAuth2 callback listener and system browser launcher for third-party trackers.
#[module]
pub struct OAuthCallback;

#[module]
impl OAuthCallback {
    /// Opens an `http://` or `https://` URL in the user's default Linux browser via `xdg-open`.
    pub fn open_browser(url: String) -> bool {
        let trimmed = url.trim();
        if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
            return false;
        }
        Command::new("xdg-open")
            .arg(trimmed)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .is_ok()
    }

    /// Reserve the loopback port before launching the browser.
    pub fn listen(port: u16, state: String) -> bool {
        let Ok(mut slot) = OAUTH_LISTENER.lock() else { return false };
        if slot.is_some() || state.is_empty() || port == 0 {
            return false;
        }
        let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) else { return false };
        if listener.set_nonblocking(true).is_err() {
            return false;
        }
        *slot = Some((state, listener));
        true
    }

    /// Release only the listener owned by this authorization.
    pub fn cancel(state: String) {
        if let Ok(mut slot) = OAUTH_LISTENER.lock()
            && slot.as_ref().is_some_and(|(current, _)| current == &state)
        {
            *slot = None;
        }
    }

    /// Poll the reserved port without keeping it alive after cancellation.
    pub async fn await_callback(expected_state: String, timeout_secs: u32, messages: String) -> String {
        let timeout = Duration::from_secs(u64::from(timeout_secs.clamp(5, 300)));
        let page = CallbackMessages::from_json(&messages);
        run_on_thread(move || {
            let result = wait_for_redirect(&expected_state, timeout, &page, || {
                let slot = OAUTH_LISTENER.lock().ok()?;
                let (state, listener) = slot.as_ref()?;
                (state == &expected_state).then(|| listener.accept())
            });
            Self::cancel(expected_state);
            result
        }).await
    }
}

struct ThreadFutureState<T> {
    result: Option<T>,
    waker: Option<Waker>,
}

struct ThreadFuture<T> {
    state: Arc<Mutex<ThreadFutureState<T>>>,
}

impl<T> Future for ThreadFuture<T> {
    type Output = T;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(val) = guard.result.take() {
            Poll::Ready(val)
        } else {
            guard.waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

fn run_on_thread<T, F>(f: F) -> ThreadFuture<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let state = Arc::new(Mutex::new(ThreadFutureState {
        result: None,
        waker: None,
    }));
    let worker_state = Arc::clone(&state);
    thread::spawn(move || {
        let value = f();
        let mut guard = worker_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.result = Some(value);
        if let Some(waker) = guard.waker.take() {
            waker.wake();
        }
    });
    ThreadFuture { state }
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

#[derive(Debug, PartialEq)]
struct OAuthFailure {
    code: &'static str,
    detail: String,
}

impl OAuthFailure {
    fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into() }
    }
}

#[derive(Default)]
struct CallbackMessages {
    success_title: String,
    success_heading: String,
    success_body: String,
    error_title: String,
    error_heading: String,
    error_body: String,
}

impl CallbackMessages {
    fn from_json(raw: &str) -> Self {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
            return Self::default();
        };
        let text = |key: &str| {
            value.get(key).and_then(|v| v.as_str()).unwrap_or("").to_owned()
        };
        Self {
            success_title: text("successTitle"),
            success_heading: text("successHeading"),
            success_body: text("successBody"),
            error_title: text("errorTitle"),
            error_heading: text("errorHeading"),
            error_body: text("errorBody"),
        }
    }
}

fn oauth_error_json(code: &str, detail: &str) -> String {
    if detail.is_empty() {
        format!(r#"{{"ok":false,"error":"{}"}}"#, json_escape(code))
    } else {
        format!(
            r#"{{"ok":false,"error":"{}","detail":"{}"}}"#,
            json_escape(code),
            json_escape(detail)
        )
    }
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

fn callback_page(title: &str, heading: &str, body: &str) -> String {
    let title = html_escape(title);
    let heading = html_escape(heading);
    let body = html_escape(body);
    if body.is_empty() {
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body><h2>{heading}</h2></body></html>"
        )
    } else {
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title></head><body style=\"font-family:system-ui,sans-serif;background:#09090b;color:#f4f4f5;display:flex;align-items:center;justify-content:center;height:100vh;margin:0\"><div style=\"text-align:center\"><h2>{heading}</h2><p style=\"color:#a1a1aa\">{body}</p></div></body></html>"
        )
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_oauth_query_from_request(request: &str, expected_state: &str) -> Result<(String, String), OAuthFailure> {
    let first_line = request.lines().next().unwrap_or("");
    let target = first_line.split_whitespace().nth(1).unwrap_or("");
    let query = target.split_once('?').map(|(_, q)| q).unwrap_or("");

    let mut code = None;
    let mut state = String::new();
    let mut error = None;
    let mut error_desc = None;

    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let val = percent_decode(v);
        match k {
            "code" => code = Some(val),
            "state" => state = val,
            "error" => error = Some(val),
            "error_description" => error_desc = Some(val),
            _ => {}
        }
    }

    if let Some(err) = error {
        let detail = error_desc.unwrap_or(err);
        return Err(OAuthFailure::new("denied", detail));
    }

    if !expected_state.is_empty() && state != expected_state {
        return Err(OAuthFailure::new("state_mismatch", ""));
    }

    match code.filter(|c| !c.trim().is_empty()) {
        Some(c) => Ok((c, state)),
        None => Err(OAuthFailure::new("missing_code", "")),
    }
}

#[cfg(test)]
fn accept_oauth_on_listener(
    listener: &TcpListener,
    expected_state: &str,
    timeout: Duration,
) -> String {
    let _ = listener.set_nonblocking(true);
    wait_for_redirect(expected_state, timeout, &CallbackMessages::default(), || Some(listener.accept()))
}

fn wait_for_redirect(
    expected_state: &str,
    timeout: Duration,
    page: &CallbackMessages,
    accept: impl Fn() -> Option<std::io::Result<(std::net::TcpStream, std::net::SocketAddr)>>,
) -> String {
    let deadline = Instant::now() + timeout;

    while Instant::now() < deadline {
        let Some(incoming) = accept() else { return oauth_error_json("cancelled", "") };
        match incoming {
            Ok((mut stream, _addr)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let parsed = parse_oauth_query_from_request(&req, expected_state);

                let (status_line, body) = match &parsed {
                    Ok(_) => (
                        "HTTP/1.1 200 OK",
                        callback_page(&page.success_title, &page.success_heading, &page.success_body),
                    ),
                    Err(_) => (
                        "HTTP/1.1 400 Bad Request",
                        callback_page(&page.error_title, &page.error_heading, &page.error_body),
                    ),
                };

                let response = format!(
                    "{status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();

                return match parsed {
                    Ok((code, state)) => format!(
                        r#"{{"ok":true,"code":"{}","state":"{}"}}"#,
                        json_escape(&code),
                        json_escape(&state)
                    ),
                    Err(failure) => oauth_error_json(failure.code, &failure.detail),
                };
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(40));
            }
            Err(err) => return oauth_error_json("listen_failed", &err.to_string()),
        }
    }

    oauth_error_json("timeout", "")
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
    fn dedup_tagged_discovery_packets_injects_kind_and_dedups_per_kind_and_id() {
        let packets = vec![
            (
                "emby",
                r#"{"Id":"srv1","Name":"Missing Address"}"#.to_owned(),
            ),
            (
                "emby",
                r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Home Emby"}"#.to_owned(),
            ),
            (
                "emby",
                r#"{"Address":"http://192.168.1.8:8096","Id":"srv1","Name":"Duplicate"}"#.to_owned(),
            ),
            (
                "jellyfin",
                r#"{"Address":"http://192.168.1.9:8096","Id":"srv1","Name":"Home Jellyfin"}"#.to_owned(),
            ),
            ("jellyfin", "malformed".to_owned()),
            ("jellyfin", r#"{"Address":"http://192.168.1.10:8096","Id":"","Name":"Empty"}"#.to_owned()),
        ];
        let json = dedup_tagged_discovery_packets(&packets);
        let parsed: Vec<serde_json::Value> = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0]["Kind"], "emby");
        assert_eq!(parsed[0]["Name"], "Home Emby");
        assert_eq!(parsed[1]["Kind"], "jellyfin");
        assert_eq!(parsed[1]["Name"], "Home Jellyfin");
    }

    #[test]
    fn remove_snapshots_supports_emby_and_jellyfin_and_rejects_unknown_prefixes() {
        let temp_dir = std::env::temp_dir().join(format!("nexus-snap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(write_cache_in_dir(&temp_dir, "v2-emby-srv1-u1-home", r#"{"ok":1}"#));
        assert!(write_cache_in_dir(&temp_dir, "v2-jellyfin-srv1-u1-home", r#"{"ok":2}"#));
        assert!(write_cache_in_dir(&temp_dir, "v2-jellyfin-srv2-u1-home", r#"{"ok":3}"#));

        assert!(!remove_snapshots_in_dir(&temp_dir, "v2-plex-srv1-"));
        assert!(!remove_snapshots_in_dir(&temp_dir, "v2-jellyfin-srv1"));
        assert!(remove_snapshots_in_dir(&temp_dir, "v2-jellyfin-srv1-"));
        assert_eq!(read_cache_in_dir(&temp_dir, "v2-jellyfin-srv1-u1-home"), None);
        assert!(read_cache_in_dir(&temp_dir, "v2-jellyfin-srv2-u1-home").is_some());
        assert!(read_cache_in_dir(&temp_dir, "v2-emby-srv1-u1-home").is_some());

        assert!(remove_snapshots_in_dir(&temp_dir, "v2-emby-srv1-"));
        assert_eq!(read_cache_in_dir(&temp_dir, "v2-emby-srv1-u1-home"), None);

        let _ = fs::remove_dir_all(&temp_dir);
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

    #[test]
    fn zenity_initial_dir_appends_trailing_slash_for_existing_dir() {
        let temp_dir = std::env::temp_dir().join(format!("nexus-pickdir-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&temp_dir);

        let formatted = format_zenity_initial_dir(&temp_dir.to_string_lossy()).unwrap();
        assert!(formatted.ends_with('/'));
        assert!(formatted.starts_with(&temp_dir.to_string_lossy().to_string()));
        assert_eq!(format_zenity_initial_dir(""), None);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn oauth_query_parser_validates_state_and_errors() {
        let ok = parse_oauth_query_from_request(
            "GET /callback?code=abc%2B123&state=st-9 HTTP/1.1\r\nHost: localhost\r\n\r\n",
            "st-9",
        );
        assert_eq!(ok, Ok(("abc+123".to_owned(), "st-9".to_owned())));

        let mismatch = parse_oauth_query_from_request(
            "GET /callback?code=abc&state=wrong HTTP/1.1\r\n\r\n",
            "st-9",
        );
        assert!(mismatch.is_err());

        let denied = parse_oauth_query_from_request(
            "GET /callback?error=access_denied&error_description=user+cancelled HTTP/1.1\r\n\r\n",
            "st-9",
        );
        let denied = denied.unwrap_err();
        assert_eq!(denied.code, "denied");
        assert!(denied.detail.contains("user cancelled"));
    }

    #[test]
    fn oauth_callback_listener_accepts_loopback_redirect() {
        use std::net::TcpStream;

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().unwrap().port();
        let client = thread::spawn(move || {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            let req = "GET /callback?code=tok_xyz&state=state_42 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
            stream.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            let _ = stream.read_to_string(&mut resp);
            resp
        });

        let result = accept_oauth_on_listener(&listener, "state_42", Duration::from_secs(3));
        let http_resp = client.join().unwrap();

        assert!(http_resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(result, r#"{"ok":true,"code":"tok_xyz","state":"state_42"}"#);
    }
}
