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
    if let Ok(out) = Command::new("scutil").args(["--get", "ComputerName"]).output()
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
