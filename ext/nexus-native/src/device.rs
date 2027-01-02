#[cfg(target_os = "linux")]
use std::fs;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::Command;

use nsh_core::prelude::*;

/// Host device identity and platform metadata.
#[module]
pub struct DeviceInfo;

#[module]
impl DeviceInfo {
    /// Returns the host platform identifier (`"linux"`, `"macos"`, `"windows"`, etc.).
    pub fn platform() -> String {
        std::env::consts::OS.to_owned()
    }

    /// NSH swaps the whole installation. Never replace a shared directory.
    pub fn portable_update_ready() -> bool {
        cfg!(windows)
            && std::env::current_exe()
                .ok()
                .and_then(|exe| dedicated_install(exe.parent()?))
                .unwrap_or(false)
    }

    /// Returns the host CPU architecture (`"x86_64"`, `"aarch64"`, etc.).
    pub fn arch() -> String {
        std::env::consts::ARCH.to_owned()
    }

    /// Returns the host name, falling back to `Nexus (<os>)` when unavailable.
    pub fn device_name() -> String {
        resolve_hostname().unwrap_or_else(|| format!("Nexus ({})", std::env::consts::OS))
    }

    /// Derives a stable, machine-scoped device id from OS machine identity
    /// or hostname + architecture without exposing raw system identifiers.
    pub fn generate_device_id() -> String {
        let seed = resolve_machine_seed()
            .unwrap_or_else(|| format!("{}-{}", Self::device_name(), std::env::consts::ARCH));
        format!("nexus-{:016x}", fnv1a_64(seed.as_bytes()))
    }
}

fn resolve_machine_seed() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        for path in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
            if let Ok(raw) = fs::read_to_string(path) {
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if line.contains("IOPlatformUUID")
                    && let Some(uuid) = line.split('"').nth(3)
                    && !uuid.trim().is_empty()
                {
                    return Some(uuid.trim().to_owned());
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = Command::new("reg")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            && out.status.success()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(guid) = text
                .lines()
                .find(|l| l.contains("MachineGuid"))
                .and_then(|l| l.split_whitespace().last())
                && !guid.trim().is_empty()
            {
                return Some(guid.trim().to_owned());
            }
        }
    }
    None
}

fn resolve_hostname() -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Ok(raw) = fs::read_to_string("/etc/hostname") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_owned());
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(out) = Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        && out.status.success()
    {
        let trimmed = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    for key in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(env_host) = std::env::var(key) {
            let trimmed = env_host.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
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

// The release ZIP records its files, relative to the portable directory.
// Fail closed on extra entries (including directories), links or read errors.
fn dedicated_install(root: &std::path::Path) -> Option<bool> {
    let inventory = std::fs::read(root.join("nexus-portable.json")).ok()?;
    let mut expected: std::collections::HashSet<String> =
        serde_json::from_slice(&inventory).ok()?;
    if !expected.contains("Nexus.exe") || !expected.contains("libmpv-2.dll") {
        return Some(false);
    }
    let mut pending = vec![root.to_owned()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(dir).ok()? {
            let entry = entry.ok()?;
            let path = entry.path();
            let name = path.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
            let kind = entry.file_type().ok()?;
            if !expected.remove(&name) || kind.is_symlink() {
                return Some(false);
            }
            if kind.is_dir() {
                pending.push(path);
            } else if !kind.is_file() {
                return Some(false);
            }
        }
    }
    Some(expected.is_empty())
}

#[cfg(test)]
mod portable_tests {
    #[test]
    fn rejects_shared_portable_directory() {
        let dir = std::env::temp_dir().join(format!("nexus-portable-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let files = ["Nexus.exe", "libmpv-2.dll", "nexus-portable.json"];
        for file in files {
            std::fs::write(dir.join(file), "").unwrap();
        }
        std::fs::write(dir.join(files[2]), serde_json::to_vec(&files).unwrap()).unwrap();
        assert_eq!(super::dedicated_install(&dir), Some(true));
        std::fs::write(dir.join("personal.txt"), "").unwrap();
        assert_eq!(super::dedicated_install(&dir), Some(false));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
