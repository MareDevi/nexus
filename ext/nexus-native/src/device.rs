use std::fs;

use nsh_core::prelude::*;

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
