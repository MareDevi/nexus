//! Cross-platform system media integration (`SystemMedia` nshm).
//!
//! - Linux: native D-Bus MPRIS2 (`org.mpris.MediaPlayer2.moe.maredevi.nexus`) via pure-Rust `zbus`.
//! - Windows: SMTC placeholder/bridge ready for WinRT integration, degrading safely when unavailable.

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::blocking::run_on_thread;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum PlaybackStatus {
    Playing,
    Paused,
    #[default]
    Stopped,
}

impl PlaybackStatus {
    fn from_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "playing" => Self::Playing,
            "paused" => Self::Paused,
            _ => Self::Stopped,
        }
    }

    #[cfg(target_os = "linux")]
    fn as_mpris_str(self) -> &'static str {
        match self {
            Self::Playing => "Playing",
            Self::Paused => "Paused",
            Self::Stopped => "Stopped",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct MediaSnapshot {
    pub status: PlaybackStatus,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub art_url: String,
    pub track_id: String,
    pub duration_us: i64,
    pub position_us: i64,
    pub updated_at: Instant,
    pub rate: f64,
    pub volume: f64,
    pub can_go_next: bool,
    pub can_go_previous: bool,
    pub can_seek: bool,
}

impl Default for MediaSnapshot {
    fn default() -> Self {
        Self {
            status: PlaybackStatus::Stopped,
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            art_url: String::new(),
            track_id: String::new(),
            duration_us: 0,
            position_us: 0,
            updated_at: Instant::now(),
            rate: 1.0,
            volume: 1.0,
            can_go_next: false,
            can_go_previous: false,
            can_seek: false,
        }
    }
}

#[cfg(any(target_os = "linux", test))]
impl MediaSnapshot {
    pub(crate) fn effective_position_us(&self, now: Instant) -> i64 {
        let base = self.position_us.max(0);
        let computed = if self.status == PlaybackStatus::Playing {
            let elapsed_secs = now.saturating_duration_since(self.updated_at).as_secs_f64();
            let rate = if self.rate.is_finite() && self.rate > 0.0 {
                self.rate
            } else {
                1.0
            };
            base.saturating_add((elapsed_secs * rate * 1_000_000.0) as i64)
        } else {
            base
        };
        if self.duration_us > 0 {
            computed.clamp(0, self.duration_us)
        } else {
            computed.max(0)
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatePayload {
    #[serde(default)]
    status: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: String,
    #[serde(default)]
    album: String,
    #[serde(default)]
    art_url: String,
    #[serde(default)]
    track_id: String,
    #[serde(default)]
    duration_seconds: f64,
    #[serde(default)]
    position_seconds: f64,
    #[serde(default = "default_rate")]
    rate: f64,
    #[serde(default = "default_volume")]
    volume: f64,
    #[serde(default)]
    can_go_next: bool,
    #[serde(default)]
    can_go_previous: bool,
    #[serde(default)]
    can_seek: bool,
}

fn default_rate() -> f64 {
    1.0
}

fn default_volume() -> f64 {
    100.0
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
#[cfg_attr(
    not(target_os = "linux"),
    expect(
        dead_code,
        reason = "Only MPRIS currently produces the full command set"
    )
)]
pub(crate) enum MediaCommand {
    Play,
    Pause,
    PlayPause,
    Stop,
    Next,
    Previous,
    Raise,
    Quit,
    Seek {
        #[serde(rename = "offsetSeconds")]
        offset_seconds: f64,
    },
    SetPosition {
        #[serde(rename = "positionSeconds")]
        position_seconds: f64,
    },
    SetVolume {
        volume: f64,
    },
    SetRate {
        rate: f64,
    },
}

#[derive(Debug, Default)]
pub(crate) struct CommandQueue {
    items: VecDeque<MediaCommand>,
    stopped: bool,
}

pub(crate) struct SharedMediaState {
    pub snapshot: Mutex<MediaSnapshot>,
    pub commands: Mutex<CommandQueue>,
    pub command_cv: Condvar,
}

impl SharedMediaState {
    fn new() -> Self {
        Self {
            snapshot: Mutex::new(MediaSnapshot::default()),
            commands: Mutex::new(CommandQueue::default()),
            command_cv: Condvar::new(),
        }
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn push_command(&self, cmd: MediaCommand) {
        if let Ok(mut guard) = self.commands.lock() {
            if guard.items.len() >= 64 {
                guard.items.pop_front();
            }
            guard.items.push_back(cmd);
            self.command_cv.notify_one();
        }
    }

    pub(crate) fn reset_queue(&self, stopped: bool) {
        if let Ok(mut guard) = self.commands.lock() {
            guard.items.clear();
            guard.stopped = stopped;
            self.command_cv.notify_all();
        }
    }

    pub(crate) fn wait_command(&self, timeout: Duration) -> Option<MediaCommand> {
        let Ok(mut guard) = self.commands.lock() else {
            return None;
        };
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(cmd) = guard.items.pop_front() {
                return Some(cmd);
            }
            if guard.stopped {
                return None;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let Ok((next_guard, wait_res)) = self.command_cv.wait_timeout(guard, remaining) else {
                return None;
            };
            guard = next_guard;
            if wait_res.timed_out() {
                return guard.items.pop_front();
            }
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SnapshotDiff {
    pub playback_status: bool,
    pub metadata: bool,
    pub volume: bool,
    pub rate: bool,
    pub capabilities: bool,
}

impl SnapshotDiff {
    fn any(self) -> bool {
        self.playback_status || self.metadata || self.volume || self.rate || self.capabilities
    }
}

fn secs_to_us(seconds: f64) -> i64 {
    if !seconds.is_finite() || seconds <= 0.0 {
        0
    } else {
        (seconds * 1_000_000.0).round() as i64
    }
}

pub(crate) fn apply_state_json(
    shared: &SharedMediaState,
    payload_json: &str,
    now: Instant,
) -> Option<SnapshotDiff> {
    let parsed: StatePayload = serde_json::from_str(payload_json).ok()?;
    let next = MediaSnapshot {
        status: PlaybackStatus::from_str(&parsed.status),
        title: parsed.title,
        artist: parsed.artist,
        album: parsed.album,
        art_url: parsed.art_url,
        track_id: parsed.track_id,
        duration_us: secs_to_us(parsed.duration_seconds),
        position_us: secs_to_us(parsed.position_seconds),
        updated_at: now,
        rate: if parsed.rate.is_finite() && parsed.rate > 0.0 {
            parsed.rate.clamp(0.25, 4.0)
        } else {
            1.0
        },
        volume: if parsed.volume.is_finite() {
            (parsed.volume / 100.0).clamp(0.0, 1.5)
        } else {
            1.0
        },
        can_go_next: parsed.can_go_next,
        can_go_previous: parsed.can_go_previous,
        can_seek: parsed.can_seek,
    };

    let mut guard = shared.snapshot.lock().ok()?;
    let diff = SnapshotDiff {
        playback_status: guard.status != next.status,
        metadata: guard.title != next.title
            || guard.artist != next.artist
            || guard.album != next.album
            || guard.art_url != next.art_url
            || guard.track_id != next.track_id
            || guard.duration_us != next.duration_us,
        volume: (guard.volume - next.volume).abs() > 0.005,
        rate: (guard.rate - next.rate).abs() > 0.005,
        capabilities: guard.can_go_next != next.can_go_next
            || guard.can_go_previous != next.can_go_previous
            || guard.can_seek != next.can_seek,
    };
    *guard = next;
    Some(diff)
}

#[cfg(target_os = "linux")]
#[derive(Debug)]
enum BackendSignal {
    PropertiesChanged(SnapshotDiff),
    Seeked(i64),
    Shutdown,
}

struct MediaRuntime {
    shared: Arc<SharedMediaState>,
    #[cfg(target_os = "linux")]
    signal_tx: Mutex<Option<std::sync::mpsc::Sender<BackendSignal>>>,
}

static MEDIA_RUNTIME: LazyLock<MediaRuntime> = LazyLock::new(|| MediaRuntime {
    shared: Arc::new(SharedMediaState::new()),
    #[cfg(target_os = "linux")]
    signal_tx: Mutex::new(None),
});

/// System media controls integration (Linux MPRIS2 / Windows SMTC).
#[module]
pub struct SystemMedia;

#[module]
impl SystemMedia {
    /// Starts or ensures the system media session is running.
    pub fn start() -> bool {
        MEDIA_RUNTIME.shared.reset_queue(false);
        #[cfg(target_os = "linux")]
        {
            linux_mpris::ensure_started(&MEDIA_RUNTIME)
        }
        #[cfg(not(target_os = "linux"))]
        {
            true
        }
    }

    /// Updates playback state and media metadata from a JSON snapshot.
    pub fn update_state(payload_json: String) -> bool {
        let Some(diff) = apply_state_json(&MEDIA_RUNTIME.shared, &payload_json, Instant::now())
        else {
            return false;
        };
        if !diff.any() {
            return true;
        }
        #[cfg(target_os = "linux")]
        linux_mpris::notify(&MEDIA_RUNTIME, BackendSignal::PropertiesChanged(diff));
        true
    }

    /// Emits a Seeked signal with the new playback position in seconds.
    pub fn notify_seeked(position_seconds: f64) -> bool {
        let pos_us = secs_to_us(position_seconds);
        if let Ok(mut guard) = MEDIA_RUNTIME.shared.snapshot.lock() {
            guard.position_us = pos_us;
            guard.updated_at = Instant::now();
        }
        #[cfg(target_os = "linux")]
        {
            linux_mpris::notify(&MEDIA_RUNTIME, BackendSignal::Seeked(pos_us));
        }
        true
    }

    /// Clears active media metadata and wakes any pending `next_command` waiters.
    pub fn stop() -> bool {
        if let Ok(mut guard) = MEDIA_RUNTIME.shared.snapshot.lock() {
            *guard = MediaSnapshot::default();
        }
        MEDIA_RUNTIME.shared.reset_queue(true);
        #[cfg(target_os = "linux")]
        {
            linux_mpris::shutdown(&MEDIA_RUNTIME);
        }
        true
    }

    /// Waits for the next system media control command (JSON) or returns `""` on timeout/stop.
    pub async fn next_command(timeout_ms: u32) -> String {
        let clamped = Duration::from_millis(u64::from(timeout_ms.clamp(50, 5000)));
        let shared = Arc::clone(&MEDIA_RUNTIME.shared);
        run_on_thread(move || {
            shared
                .wait_command(clamped)
                .and_then(|cmd| serde_json::to_string(&cmd).ok())
                .unwrap_or_default()
        })
        .await
    }
}

#[cfg(target_os = "linux")]
mod linux_mpris {
    use super::*;
    use std::collections::HashMap;
    use std::sync::mpsc;
    use std::thread;
    use zbus::blocking::connection::Builder as ConnectionBuilder;
    use zbus::interface;
    use zbus::object_server::SignalEmitter;
    use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};

    const OBJECT_PATH: &str = "/org/mpris/MediaPlayer2";
    const BUS_NAME_BASE: &str = "org.mpris.MediaPlayer2.moe.maredevi.nexus";

    struct MprisRoot {
        shared: Arc<SharedMediaState>,
    }

    #[interface(name = "org.mpris.MediaPlayer2")]
    impl MprisRoot {
        fn raise(&self) {
            self.shared.push_command(MediaCommand::Raise);
        }

        fn quit(&self) {
            self.shared.push_command(MediaCommand::Quit);
        }

        #[zbus(property)]
        fn can_quit(&self) -> bool {
            false
        }

        #[zbus(property)]
        fn can_raise(&self) -> bool {
            true
        }

        #[zbus(property)]
        fn has_track_list(&self) -> bool {
            false
        }

        #[zbus(property)]
        fn identity(&self) -> &str {
            "Nexus"
        }

        #[zbus(property)]
        fn desktop_entry(&self) -> &str {
            "moe.maredevi.nexus"
        }

        #[zbus(property)]
        fn supported_uri_schemes(&self) -> Vec<String> {
            vec!["http".into(), "https".into()]
        }

        #[zbus(property)]
        fn supported_mime_types(&self) -> Vec<String> {
            vec![
                "video/mp4".into(),
                "video/x-matroska".into(),
                "video/webm".into(),
            ]
        }
    }

    struct MprisPlayer {
        shared: Arc<SharedMediaState>,
    }

    #[interface(name = "org.mpris.MediaPlayer2.Player")]
    impl MprisPlayer {
        fn next(&self) {
            self.shared.push_command(MediaCommand::Next);
        }

        fn previous(&self) {
            self.shared.push_command(MediaCommand::Previous);
        }

        fn pause(&self) {
            self.shared.push_command(MediaCommand::Pause);
        }

        fn play_pause(&self) {
            self.shared.push_command(MediaCommand::PlayPause);
        }

        fn stop(&self) {
            self.shared.push_command(MediaCommand::Stop);
        }

        fn play(&self) {
            self.shared.push_command(MediaCommand::Play);
        }

        fn seek(&self, offset: i64) {
            self.shared.push_command(MediaCommand::Seek {
                offset_seconds: offset as f64 / 1_000_000.0,
            });
        }

        fn set_position(&self, _track_id: ObjectPath<'_>, position: i64) {
            self.shared.push_command(MediaCommand::SetPosition {
                position_seconds: (position.max(0) as f64) / 1_000_000.0,
            });
        }

        fn open_uri(&self, _uri: &str) {}

        #[zbus(signal)]
        async fn seeked(emitter: &SignalEmitter<'_>, position: i64) -> zbus::Result<()>;

        #[zbus(property)]
        fn playback_status(&self) -> String {
            self.shared
                .snapshot
                .lock()
                .map(|s| s.status.as_mpris_str().to_owned())
                .unwrap_or_else(|_| "Stopped".to_owned())
        }

        #[zbus(property)]
        fn rate(&self) -> f64 {
            self.shared.snapshot.lock().map(|s| s.rate).unwrap_or(1.0)
        }

        #[zbus(property)]
        fn set_rate(&self, rate: f64) {
            if rate.is_finite() && rate > 0.0 {
                self.shared.push_command(MediaCommand::SetRate {
                    rate: rate.clamp(0.25, 4.0),
                });
            }
        }

        #[zbus(property)]
        fn metadata(&self) -> HashMap<String, OwnedValue> {
            let snap = self
                .shared
                .snapshot
                .lock()
                .map(|s| s.clone())
                .unwrap_or_default();
            build_mpris_metadata(&snap)
        }

        #[zbus(property)]
        fn volume(&self) -> f64 {
            self.shared.snapshot.lock().map(|s| s.volume).unwrap_or(1.0)
        }

        #[zbus(property)]
        fn set_volume(&self, volume: f64) {
            if volume.is_finite() {
                self.shared.push_command(MediaCommand::SetVolume {
                    volume: (volume.clamp(0.0, 1.5) * 100.0),
                });
            }
        }

        #[zbus(property)]
        fn position(&self) -> i64 {
            self.shared
                .snapshot
                .lock()
                .map(|s| s.effective_position_us(Instant::now()))
                .unwrap_or(0)
        }

        #[zbus(property)]
        fn minimum_rate(&self) -> f64 {
            0.25
        }

        #[zbus(property)]
        fn maximum_rate(&self) -> f64 {
            4.0
        }

        #[zbus(property)]
        fn can_go_next(&self) -> bool {
            self.shared
                .snapshot
                .lock()
                .map(|s| s.can_go_next)
                .unwrap_or(false)
        }

        #[zbus(property)]
        fn can_go_previous(&self) -> bool {
            self.shared
                .snapshot
                .lock()
                .map(|s| s.can_go_previous)
                .unwrap_or(false)
        }

        #[zbus(property)]
        fn can_play(&self) -> bool {
            true
        }

        #[zbus(property)]
        fn can_pause(&self) -> bool {
            true
        }

        #[zbus(property)]
        fn can_seek(&self) -> bool {
            self.shared
                .snapshot
                .lock()
                .map(|s| s.can_seek)
                .unwrap_or(false)
        }

        #[zbus(property)]
        fn can_control(&self) -> bool {
            true
        }
    }

    pub(super) fn sanitize_track_path(track_id: &str) -> String {
        let safe: String = track_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
            .take(64)
            .collect();
        if safe.is_empty() {
            "/moe/maredevi/nexus/track/current".to_owned()
        } else {
            format!("/moe/maredevi/nexus/track/{safe}")
        }
    }

    pub(super) fn build_mpris_metadata(snap: &MediaSnapshot) -> HashMap<String, OwnedValue> {
        let mut map = HashMap::new();
        let path_str = sanitize_track_path(&snap.track_id);
        if let Ok(path) = ObjectPath::try_from(path_str.as_str()) {
            let owned_path = OwnedObjectPath::from(path);
            if let Ok(val) = OwnedValue::try_from(Value::from(owned_path)) {
                map.insert("mpris:trackid".to_owned(), val);
            }
        }
        if snap.duration_us > 0
            && let Ok(val) = OwnedValue::try_from(Value::from(snap.duration_us))
        {
            map.insert("mpris:length".to_owned(), val);
        }
        if !snap.title.is_empty()
            && let Ok(val) = OwnedValue::try_from(Value::from(snap.title.as_str()))
        {
            map.insert("xesam:title".to_owned(), val);
        }
        if !snap.artist.is_empty()
            && let Ok(val) = OwnedValue::try_from(Value::from(vec![snap.artist.clone()]))
        {
            map.insert("xesam:artist".to_owned(), val);
        }
        if !snap.album.is_empty()
            && let Ok(val) = OwnedValue::try_from(Value::from(snap.album.as_str()))
        {
            map.insert("xesam:album".to_owned(), val);
        }
        if !snap.art_url.is_empty()
            && let Ok(val) = OwnedValue::try_from(Value::from(snap.art_url.as_str()))
        {
            map.insert("mpris:artUrl".to_owned(), val);
        }
        map
    }

    pub(super) fn ensure_started(runtime: &MediaRuntime) -> bool {
        let Ok(mut slot) = runtime.signal_tx.lock() else {
            return false;
        };
        if slot.is_some() {
            return true;
        }

        let (tx, rx) = mpsc::channel::<BackendSignal>();
        let (ready_tx, ready_rx) = mpsc::channel::<bool>();
        let shared = Arc::clone(&runtime.shared);

        let spawned = thread::Builder::new()
            .name("nexus-mpris".into())
            .spawn(move || {
                let conn = build_mpris_connection(Arc::clone(&shared));
                let Ok(conn) = conn else {
                    let _ = ready_tx.send(false);
                    return;
                };
                let _ = ready_tx.send(true);

                while let Ok(signal) = rx.recv() {
                    match signal {
                        BackendSignal::Shutdown => break,
                        BackendSignal::Seeked(pos_us) => {
                            if let Ok(iface_ref) = conn
                                .object_server()
                                .interface::<_, MprisPlayer>(OBJECT_PATH)
                            {
                                let _ = zbus::block_on(MprisPlayer::seeked(
                                    iface_ref.signal_emitter(),
                                    pos_us,
                                ));
                            }
                        }
                        BackendSignal::PropertiesChanged(diff) => {
                            if let Ok(iface_ref) = conn
                                .object_server()
                                .interface::<_, MprisPlayer>(OBJECT_PATH)
                            {
                                let emitter = iface_ref.signal_emitter();
                                let player = iface_ref.get();
                                let _ = zbus::block_on(async {
                                    if diff.playback_status {
                                        let _ = player.playback_status_changed(emitter).await;
                                    }
                                    if diff.metadata {
                                        let _ = player.metadata_changed(emitter).await;
                                    }
                                    if diff.volume {
                                        let _ = player.volume_changed(emitter).await;
                                    }
                                    if diff.rate {
                                        let _ = player.rate_changed(emitter).await;
                                    }
                                    if diff.capabilities {
                                        let _ = player.can_go_next_changed(emitter).await;
                                        let _ = player.can_go_previous_changed(emitter).await;
                                        let _ = player.can_seek_changed(emitter).await;
                                    }
                                });
                            }
                        }
                    }
                }
            });

        if spawned.is_err() {
            return false;
        }
        let ok = ready_rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap_or(false);
        if ok {
            *slot = Some(tx);
        }
        ok
    }

    fn build_mpris_connection(
        shared: Arc<SharedMediaState>,
    ) -> zbus::Result<zbus::blocking::Connection> {
        let root = MprisRoot {
            shared: Arc::clone(&shared),
        };
        let player = MprisPlayer { shared };
        let base_builder = ConnectionBuilder::session()?
            .serve_at(OBJECT_PATH, root)?
            .serve_at(OBJECT_PATH, player)?;
        match base_builder.name(BUS_NAME_BASE)?.build() {
            Ok(conn) => Ok(conn),
            Err(_) => {
                let fallback_name = format!("{BUS_NAME_BASE}.instance{}", std::process::id());
                let root2 = MprisRoot {
                    shared: Arc::clone(&MEDIA_RUNTIME.shared),
                };
                let player2 = MprisPlayer {
                    shared: Arc::clone(&MEDIA_RUNTIME.shared),
                };
                ConnectionBuilder::session()?
                    .serve_at(OBJECT_PATH, root2)?
                    .serve_at(OBJECT_PATH, player2)?
                    .name(fallback_name)?
                    .build()
            }
        }
    }

    pub(super) fn notify(runtime: &MediaRuntime, signal: BackendSignal) {
        if let Ok(mut slot) = runtime.signal_tx.lock()
            && let Some(tx) = slot.as_ref()
            && tx.send(signal).is_err()
        {
            *slot = None;
        }
    }

    pub(super) fn shutdown(runtime: &MediaRuntime) {
        if let Ok(mut slot) = runtime.signal_tx.lock()
            && let Some(tx) = slot.take()
        {
            let _ = tx.send(BackendSignal::Shutdown);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_position_extrapolates_only_while_playing_and_clamps_to_duration() {
        let base = Instant::now();
        let snap = MediaSnapshot {
            status: PlaybackStatus::Playing,
            duration_us: 100_000_000,
            position_us: 20_000_000,
            updated_at: base,
            rate: 1.5,
            ..Default::default()
        };
        assert_eq!(
            snap.effective_position_us(base + Duration::from_secs(10)),
            35_000_000
        );
        assert_eq!(
            snap.effective_position_us(base + Duration::from_secs(90)),
            100_000_000
        );

        let paused = MediaSnapshot {
            status: PlaybackStatus::Paused,
            ..snap
        };
        assert_eq!(
            paused.effective_position_us(base + Duration::from_secs(30)),
            20_000_000
        );
    }

    #[test]
    fn apply_state_json_detects_discrete_diffs_and_clamps_values() {
        let shared = SharedMediaState::new();
        let t0 = Instant::now();
        let diff1 = apply_state_json(
            &shared,
            r#"{"status":"playing","title":"Dune","artist":"2021","durationSeconds":9300,"positionSeconds":12,"rate":1.25,"volume":80,"canGoNext":true,"canSeek":true}"#,
            t0,
        )
        .expect("valid json");
        assert!(diff1.playback_status);
        assert!(diff1.metadata);
        assert!(diff1.volume);
        assert!(diff1.rate);
        assert!(diff1.capabilities);

        // Position-only update must not flag discrete property changes
        let diff2 = apply_state_json(
            &shared,
            r#"{"status":"playing","title":"Dune","artist":"2021","durationSeconds":9300,"positionSeconds":25,"rate":1.25,"volume":80,"canGoNext":true,"canSeek":true}"#,
            t0 + Duration::from_secs(13),
        )
        .expect("valid json");
        assert!(!diff2.playback_status);
        assert!(!diff2.metadata);
        assert!(!diff2.volume);
        assert!(!diff2.rate);
        assert!(!diff2.capabilities);

        assert!(apply_state_json(&shared, "{invalid", t0).is_none());
    }

    #[test]
    fn command_queue_delivers_fifo_and_unblocks_on_stop() {
        let shared = SharedMediaState::new();
        shared.push_command(MediaCommand::PlayPause);
        shared.push_command(MediaCommand::Seek {
            offset_seconds: 15.0,
        });
        assert_eq!(
            shared.wait_command(Duration::from_millis(50)),
            Some(MediaCommand::PlayPause)
        );
        assert_eq!(
            shared.wait_command(Duration::from_millis(50)),
            Some(MediaCommand::Seek {
                offset_seconds: 15.0
            })
        );
        shared.reset_queue(true);
        assert_eq!(shared.wait_command(Duration::from_millis(50)), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn mpris_metadata_sanitizes_track_path_and_populates_fields() {
        assert_eq!(
            linux_mpris::sanitize_track_path("ep-123/abc"),
            "/moe/maredevi/nexus/track/ep123abc"
        );
        assert_eq!(
            linux_mpris::sanitize_track_path("///"),
            "/moe/maredevi/nexus/track/current"
        );
        let snap = MediaSnapshot {
            title: "Episode 1".into(),
            artist: "Frieren".into(),
            album: "Season 1".into(),
            art_url: "https://example.com/poster.jpg".into(),
            track_id: "item_42".into(),
            duration_us: 1_440_000_000,
            ..Default::default()
        };
        let meta = linux_mpris::build_mpris_metadata(&snap);
        assert!(meta.contains_key("mpris:trackid"));
        assert!(meta.contains_key("mpris:length"));
        assert!(meta.contains_key("xesam:title"));
        assert!(meta.contains_key("xesam:artist"));
        assert!(meta.contains_key("xesam:album"));
        assert!(meta.contains_key("mpris:artUrl"));
    }
}
