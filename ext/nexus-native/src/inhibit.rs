//! Cross-platform display/idle sleep inhibition (`PowerInhibit` nshm).

use std::sync::{LazyLock, Mutex};

use nsh_core::prelude::*;

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveLock {
    #[cfg(target_os = "linux")]
    Portal { request_path: String },
    #[cfg(target_os = "linux")]
    ScreenSaver { cookie: u32 },
    #[cfg(windows)]
    Win32ExecutionState,
    #[cfg(not(any(target_os = "linux", windows)))]
    Unsupported,
}

#[derive(Default)]
struct InhibitManager {
    lock: Option<ActiveLock>,
}

static INHIBIT: LazyLock<Mutex<InhibitManager>> =
    LazyLock::new(|| Mutex::new(InhibitManager::default()));

/// Prevents screen blanking and idle sleep during active video playback.
#[module]
pub struct PowerInhibit;

#[module]
impl PowerInhibit {
    /// Acquires an idle/display sleep inhibition lock (idempotent).
    pub fn acquire(reason: String) -> bool {
        let trimmed = reason.trim();
        let reason_text = if trimmed.is_empty() {
            "Playing video"
        } else {
            trimmed
        };
        let Ok(mut guard) = INHIBIT.lock() else {
            return false;
        };
        if guard.lock.is_some() {
            return true;
        }
        match acquire_platform(reason_text) {
            Some(lock) => {
                guard.lock = Some(lock);
                true
            }
            None => false,
        }
    }

    /// Releases any active idle/display sleep inhibition lock (idempotent).
    pub fn release() -> bool {
        let Ok(mut guard) = INHIBIT.lock() else {
            return false;
        };
        if let Some(lock) = guard.lock.take() {
            release_platform(lock);
        }
        true
    }

    /// Returns whether an inhibition lock is currently held.
    pub fn is_active() -> bool {
        INHIBIT.lock().is_ok_and(|g| g.lock.is_some())
    }
}

#[cfg(target_os = "linux")]
fn acquire_platform(reason: &str) -> Option<ActiveLock> {
    use std::collections::HashMap;
    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, Value};

    let conn = Connection::session().ok()?;

    // 1. Prefer XDG Desktop Portal Inhibit (Flatpak/Wayland sandbox friendly).
    if let Ok(portal) = Proxy::new(
        &conn,
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.Inhibit",
    ) {
        // Flag 8 = Idle (prevent session from going idle / screensaver).
        const INHIBIT_IDLE: u32 = 8;
        let mut options: HashMap<&str, Value<'_>> = HashMap::new();
        options.insert("reason", Value::from(reason));
        if let Ok(path) =
            portal.call::<_, _, OwnedObjectPath>("Inhibit", &("", INHIBIT_IDLE, options))
        {
            return Some(ActiveLock::Portal {
                request_path: path.as_str().to_owned(),
            });
        }
    }

    // 2. Fallback to org.freedesktop.ScreenSaver.Inhibit.
    if let Ok(ss) = Proxy::new(
        &conn,
        "org.freedesktop.ScreenSaver",
        "/ScreenSaver",
        "org.freedesktop.ScreenSaver",
    ) && let Ok(cookie) = ss.call::<_, _, u32>("Inhibit", &("Nexus", reason))
    {
        return Some(ActiveLock::ScreenSaver { cookie });
    }

    None
}

#[cfg(target_os = "linux")]
fn release_platform(lock: ActiveLock) {
    use zbus::blocking::{Connection, Proxy};

    let Ok(conn) = Connection::session() else {
        return;
    };
    match lock {
        ActiveLock::Portal { request_path } => {
            if let Ok(req) = Proxy::new(
                &conn,
                "org.freedesktop.portal.Desktop",
                request_path.as_str(),
                "org.freedesktop.portal.Request",
            ) {
                let _ = req.call::<_, _, ()>("Close", &());
            }
        }
        ActiveLock::ScreenSaver { cookie } => {
            if let Ok(ss) = Proxy::new(
                &conn,
                "org.freedesktop.ScreenSaver",
                "/ScreenSaver",
                "org.freedesktop.ScreenSaver",
            ) {
                let _ = ss.call::<_, _, ()>("UnInhibit", &(cookie,));
            }
        }
    }
}

#[cfg(windows)]
fn acquire_platform(_reason: &str) -> Option<ActiveLock> {
    use windows_sys::Win32::System::Power::{
        ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
    };
    let prev = unsafe {
        SetThreadExecutionState(ES_CONTINUOUS | ES_DISPLAY_REQUIRED | ES_SYSTEM_REQUIRED)
    };
    (prev != 0).then_some(ActiveLock::Win32ExecutionState)
}

#[cfg(windows)]
fn release_platform(_lock: ActiveLock) {
    use windows_sys::Win32::System::Power::{ES_CONTINUOUS, SetThreadExecutionState};
    unsafe {
        let _ = SetThreadExecutionState(ES_CONTINUOUS);
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
fn acquire_platform(_reason: &str) -> Option<ActiveLock> {
    None
}

#[cfg(not(any(target_os = "linux", windows)))]
fn release_platform(_lock: ActiveLock) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_is_idempotent_when_inactive() {
        assert!(PowerInhibit::release());
        assert!(!PowerInhibit::is_active());
        assert!(PowerInhibit::release());
    }
}
