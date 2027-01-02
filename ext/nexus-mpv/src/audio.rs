//! Headless audio-only `libmpv` engine for the music library (`MpvAudio` nshm).
//!
//! A single lazily-created headless `mpv_handle` runs on its own dedicated
//! background thread, fully independent from the video playback surfaces.
//! All video paths are disabled (`vid=no`, `vo=null`, `audio-display=no`) so
//! embedded album art can never open a window.

use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use nsh_core::prelude::*;
use serde_json::{Value as JsonValue, json};

const MPV_END_FILE_REASON_EOF: i32 = 0;
const MPV_END_FILE_REASON_ERROR: i32 = 4;

/// Options applied to the dedicated headless handle before `mpv_initialize()`.
pub const HEADLESS_AUDIO_OPTIONS: &[(&str, &str)] = &[
    ("config", "no"),
    ("vid", "no"),
    ("vo", "null"),
    ("audio-display", "no"),
    ("gapless-audio", "yes"),
    ("keep-open", "no"),
    ("idle", "yes"),
    ("demuxer-max-bytes", "32MiB"),
    ("network-timeout", "15"),
    ("replaygain", "track"),
    ("input-default-bindings", "no"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReplayGain {
    No,
    #[default]
    Track,
    Album,
}

impl ReplayGain {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "no" => Some(Self::No),
            "track" => Some(Self::Track),
            "album" => Some(Self::Album),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::No => "no",
            Self::Track => "track",
            Self::Album => "album",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct LoadArgs {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub generation_id: u64,
    pub start_seconds: Option<f64>,
    pub replaygain: ReplayGain,
}

impl LoadArgs {
    pub fn parse(args_json: &str) -> Result<Self, String> {
        let value: JsonValue =
            serde_json::from_str(args_json).map_err(|e| format!("invalid load args JSON: {e}"))?;
        let obj = value
            .as_object()
            .ok_or_else(|| "load args must be a JSON object".to_owned())?;

        let url = obj
            .get("url")
            .and_then(JsonValue::as_str)
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| "missing or empty `url`".to_owned())?
            .to_owned();
        if url.contains('\0') {
            return Err("`url` must not contain NUL bytes".to_owned());
        }

        let generation_id = obj
            .get("generationId")
            .and_then(JsonValue::as_u64)
            .ok_or_else(|| "missing or invalid `generationId`".to_owned())?;

        let headers = match obj.get("headers") {
            None | Some(JsonValue::Null) => Vec::new(),
            Some(JsonValue::Object(map)) => {
                let mut headers = Vec::with_capacity(map.len());
                for (name, value) in map {
                    let value = value
                        .as_str()
                        .ok_or_else(|| format!("header `{name}` must be a string"))?;
                    headers.push((name.clone(), value.to_owned()));
                }
                headers
            }
            Some(_) => return Err("`headers` must be an object of string values".to_owned()),
        };

        let start_seconds = match obj.get("startSeconds") {
            None | Some(JsonValue::Null) => None,
            Some(value) => {
                let seconds = value
                    .as_f64()
                    .ok_or_else(|| "`startSeconds` must be a number".to_owned())?;
                if !seconds.is_finite() {
                    return Err("`startSeconds` must be finite".to_owned());
                }
                Some(seconds.max(0.0))
            }
        };

        let replaygain = match obj.get("replaygain") {
            None | Some(JsonValue::Null) => ReplayGain::default(),
            Some(JsonValue::String(raw)) => {
                ReplayGain::parse(raw).ok_or_else(|| format!("invalid `replaygain`: {raw}"))?
            }
            Some(_) => return Err("`replaygain` must be a string".to_owned()),
        };

        Ok(Self {
            url,
            headers,
            generation_id,
            start_seconds,
            replaygain,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AudioStatus {
    #[default]
    Idle,
    Loading,
    Playing,
    Paused,
    Error,
}

impl AudioStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Loading => "loading",
            Self::Playing => "playing",
            Self::Paused => "paused",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioStateSnapshot {
    pub status: AudioStatus,
    pub position_seconds: f64,
    pub duration_seconds: f64,
    pub volume: f64,
    pub generation_id: u64,
    pub eof_generation_id: Option<u64>,
    pub error: Option<String>,
    pub sample_rate: Option<i64>,
    pub channels: Option<i64>,
    pub format: Option<String>,
    pub bitrate: Option<i64>,
    /// Load generation that owns the current playback; `None` when stopped.
    /// Not part of the serialized snapshot.
    pub active_generation: Option<u64>,
}

impl Default for AudioStateSnapshot {
    fn default() -> Self {
        Self {
            status: AudioStatus::Idle,
            position_seconds: 0.0,
            duration_seconds: 0.0,
            volume: 100.0,
            generation_id: 0,
            eof_generation_id: None,
            error: None,
            sample_rate: None,
            channels: None,
            format: None,
            bitrate: None,
            active_generation: None,
        }
    }
}

impl AudioStateSnapshot {
    pub fn to_json(&self) -> JsonValue {
        json!({
            "status": self.status.as_str(),
            "positionSeconds": self.position_seconds,
            "durationSeconds": self.duration_seconds,
            "volume": self.volume,
            "generationId": self.generation_id,
            "eofGenerationId": self.eof_generation_id,
            "error": self.error,
            "sampleRate": self.sample_rate,
            "channels": self.channels,
            "format": self.format,
            "bitrate": self.bitrate,
        })
    }

    pub fn to_json_string(&self) -> String {
        self.to_json().to_string()
    }

    pub fn begin_load(&mut self, generation_id: u64, start_seconds: Option<f64>) {
        self.status = AudioStatus::Loading;
        self.position_seconds = start_seconds.unwrap_or(0.0).max(0.0);
        self.duration_seconds = 0.0;
        self.generation_id = generation_id;
        self.eof_generation_id = None;
        self.error = None;
        self.sample_rate = None;
        self.channels = None;
        self.format = None;
        self.bitrate = None;
        self.active_generation = Some(generation_id);
    }

    pub fn fail_load(&mut self, generation_id: u64, start_seconds: Option<f64>, error: String) {
        self.begin_load(generation_id, start_seconds);
        self.status = AudioStatus::Error;
        self.error = Some(error);
        self.active_generation = None;
    }

    /// Clears active track state while preserving the user's volume.
    pub fn clear_for_stop(&mut self) {
        let volume = self.volume;
        *self = Self {
            volume,
            ..Self::default()
        };
    }

    pub fn mark_loaded(&mut self, generation_id: u64, paused: bool) {
        if self.active_generation != Some(generation_id) {
            return;
        }
        self.status = if paused {
            AudioStatus::Paused
        } else {
            AudioStatus::Playing
        };
        self.error = None;
    }

    /// Applies an `MPV_EVENT_END_FILE` attributed to `ended_generation`.
    /// Returns `true` only when the event belongs to the active generation.
    pub fn apply_end_file(
        &mut self,
        ended_generation: Option<u64>,
        reason: i32,
        error_code: i32,
    ) -> bool {
        let Some(ended) = ended_generation else {
            return false;
        };
        if self.active_generation != Some(ended) {
            return false;
        }
        if error_code < 0 || reason == MPV_END_FILE_REASON_ERROR {
            let detail = if error_code < 0 {
                mpv_error_text(error_code)
            } else {
                "playback error".to_owned()
            };
            self.status = AudioStatus::Error;
            self.error = Some(detail);
            self.eof_generation_id = None;
            return true;
        }
        if reason == MPV_END_FILE_REASON_EOF {
            self.status = AudioStatus::Idle;
            self.eof_generation_id = Some(ended);
        } else {
            self.clear_for_stop();
        }
        true
    }
}

fn mpv_error_text(code: i32) -> String {
    #[cfg(any(target_os = "linux", windows))]
    {
        crate::mpv::error_message(code)
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    {
        format!("mpv error {code}")
    }
}

/// Clamps a volume request to `0..=100`, rejecting non-finite values.
pub fn sanitize_volume(value: f64) -> Option<f64> {
    value.is_finite().then(|| value.clamp(0.0, 100.0))
}

fn load_reply(result: Result<(), String>) -> String {
    match result {
        Ok(()) => json!({ "ok": true }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    }
}

fn update_state(
    state: &Arc<Mutex<AudioStateSnapshot>>,
    update: impl FnOnce(&mut AudioStateSnapshot),
) {
    match state.lock() {
        Ok(mut guard) => update(&mut guard),
        Err(poisoned) => update(&mut poisoned.into_inner()),
    }
}

enum AudioCommand {
    Load(LoadArgs),
    Play,
    Pause,
    Seek(f64),
    SetVolume(f64),
    Stop,
}

struct AudioRequest {
    command: AudioCommand,
    reply: std::sync::mpsc::Sender<Result<(), String>>,
    deadline: Instant,
    generation: u64,
}

const AUDIO_COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const AUDIO_COMMAND_EXPIRED: &str = "headless audio command expired before execution";
const AUDIO_COMMAND_STALE: &str = "headless audio command generation is stale";
const AUDIO_COMMAND_TIMEOUT_ERROR: &str = "headless audio command timed out waiting for the audio thread; current state is still readable via MpvAudio.getState";

/// Dispatches a queued command after rejecting requests whose deadline elapsed or
/// whose target playback generation is no longer active.
fn dispatch_request(
    request: AudioRequest,
    active_generation: Option<u64>,
    now: Instant,
    execute: impl FnOnce(AudioCommand) -> Result<(), String>,
) {
    if request.deadline <= now {
        let _ = request.reply.send(Err(AUDIO_COMMAND_EXPIRED.to_owned()));
        return;
    }
    if !matches!(&request.command, AudioCommand::Load(_)) {
        let current_generation = active_generation.unwrap_or(0);
        if request.generation != current_generation {
            let _ = request.reply.send(Err(format!(
                "{AUDIO_COMMAND_STALE}: requested generation {}, active generation {current_generation}",
                request.generation
            )));
            return;
        }
    }
    let result = execute(request.command);
    let _ = request.reply.send(result);
}

fn await_command_reply(
    reply_rx: &std::sync::mpsc::Receiver<Result<(), String>>,
    deadline: Instant,
) -> Result<(), String> {
    match reply_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            Err(AUDIO_COMMAND_TIMEOUT_ERROR.to_owned())
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            Err("headless audio thread stopped before replying".to_owned())
        }
    }
}

#[cfg(any(target_os = "linux", windows))]
mod backend {
    use std::collections::HashMap;
    use std::ffi::{CStr, c_char, c_int};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::{Duration, Instant};

    use super::{
        AUDIO_COMMAND_TIMEOUT, AudioCommand, AudioRequest, AudioStateSnapshot, AudioStatus,
        HEADLESS_AUDIO_OPTIONS, LoadArgs, await_command_reply, dispatch_request, load_reply,
        sanitize_volume, update_state,
    };
    use crate::mpv::{self, ffi::*};

    const PROP_TIME_POS: u64 = 1;
    const PROP_DURATION: u64 = 2;
    const PROP_PAUSE: u64 = 3;
    const PROP_CORE_IDLE: u64 = 4;
    const PROP_VOLUME: u64 = 5;
    const PROP_SAMPLE_RATE: u64 = 6;
    const PROP_CHANNELS: u64 = 7;
    const PROP_FORMAT: u64 = 8;
    const PROP_BITRATE: u64 = 9;

    struct MpvHandlePtr(*mut mpv_handle);
    // SAFETY: `mpv_wakeup` may be called from any thread; every access through
    // `SharedHandle` holds its mutex, and teardown clears the slot before
    // destroying the handle.
    unsafe impl Send for MpvHandlePtr {}

    pub(super) struct SharedHandle {
        slot: Mutex<Option<MpvHandlePtr>>,
    }

    impl SharedHandle {
        pub(super) fn new() -> Self {
            Self {
                slot: Mutex::new(None),
            }
        }

        fn lock_slot(&self) -> std::sync::MutexGuard<'_, Option<MpvHandlePtr>> {
            self.slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        }

        pub(super) fn install(&self, handle: *mut mpv_handle) {
            if !handle.is_null() {
                *self.lock_slot() = Some(MpvHandlePtr(handle));
            }
        }

        pub(super) fn wakeup(&self) -> bool {
            let slot = self.lock_slot();
            let Some(ptr) = slot.as_ref() else {
                return false;
            };
            // SAFETY: the slot lock is held, so the audio thread cannot call
            // `mpv_terminate_destroy` until this `mpv_wakeup` returns.
            unsafe { mpv_wakeup(ptr.0) };
            true
        }

        pub(super) fn teardown(&self) {
            let ptr = self.lock_slot().take();
            if let Some(ptr) = ptr {
                // SAFETY: taking the pointer under the lock means no
                // concurrent `wakeup` can reach the handle anymore.
                unsafe { mpv_terminate_destroy(ptr.0) };
            }
        }
    }

    pub(super) struct AudioEngine {
        state: Arc<Mutex<AudioStateSnapshot>>,
        handle: Arc<SharedHandle>,
        tx: Option<mpsc::Sender<AudioRequest>>,
        alive: Arc<AtomicBool>,
        generation: Arc<AtomicU64>,
        init_error: Option<String>,
    }

    impl AudioEngine {
        pub(super) fn new() -> Self {
            #[cfg(target_os = "linux")]
            mpv::ensure_c_numeric_locale();

            let state = Arc::new(Mutex::new(AudioStateSnapshot::default()));
            let alive = Arc::new(AtomicBool::new(true));
            let generation = Arc::new(AtomicU64::new(0));
            let shared_handle = Arc::new(SharedHandle::new());
            let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);
            let (tx, rx) = mpsc::channel::<AudioRequest>();
            let thread_state = Arc::clone(&state);
            let thread_alive = Arc::clone(&alive);
            let thread_generation = Arc::clone(&generation);
            let thread_handle = Arc::clone(&shared_handle);

            let spawned = std::thread::Builder::new()
                .name("nexus-mpv-audio".to_owned())
                .spawn(move || {
                    audio_thread(
                        init_tx,
                        rx,
                        thread_state,
                        thread_alive,
                        thread_generation,
                        thread_handle,
                    )
                });

            if let Err(err) = spawned {
                alive.store(false, Ordering::Release);
                let message = format!("failed to spawn headless audio thread: {err}");
                nexus_diagnostics::record(nexus_diagnostics::Event::log(
                    "mpv",
                    "error",
                    format!("Headless audio unavailable: {message}"),
                ));
                return Self {
                    state,
                    handle: shared_handle,
                    tx: None,
                    alive,
                    generation,
                    init_error: Some(message),
                };
            }

            match init_rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => Self {
                    state,
                    handle: shared_handle,
                    tx: Some(tx),
                    alive,
                    generation,
                    init_error: None,
                },
                Ok(Err(err)) => {
                    alive.store(false, Ordering::Release);
                    nexus_diagnostics::record(nexus_diagnostics::Event::log(
                        "mpv",
                        "error",
                        format!("Headless audio unavailable: {err}"),
                    ));
                    Self {
                        state,
                        handle: shared_handle,
                        tx: None,
                        alive,
                        generation,
                        init_error: Some(err),
                    }
                }
                Err(_) => {
                    alive.store(false, Ordering::Release);
                    let message = "headless audio thread did not initialize".to_owned();
                    nexus_diagnostics::record(nexus_diagnostics::Event::log(
                        "mpv",
                        "error",
                        format!("Headless audio unavailable: {message}"),
                    ));
                    Self {
                        state,
                        handle: shared_handle,
                        tx: None,
                        alive,
                        generation,
                        init_error: Some(message),
                    }
                }
            }
        }

        pub(super) fn load_json(&self, args_json: &str) -> String {
            let args = match LoadArgs::parse(args_json) {
                Ok(args) => args,
                Err(err) => return load_reply(Err(err)),
            };
            let generation = args.generation_id;
            load_reply(self.send_with_generation(AudioCommand::Load(args), generation))
        }

        pub(super) fn play(&self) -> bool {
            self.send(AudioCommand::Play).is_ok()
        }

        pub(super) fn pause(&self) -> bool {
            self.send(AudioCommand::Pause).is_ok()
        }

        pub(super) fn seek(&self, seconds: f64) -> bool {
            self.send(AudioCommand::Seek(seconds)).is_ok()
        }

        pub(super) fn set_volume(&self, volume: f64) -> bool {
            self.send(AudioCommand::SetVolume(volume)).is_ok()
        }

        pub(super) fn stop(&self) -> bool {
            self.send(AudioCommand::Stop).is_ok()
        }

        pub(super) fn state_json(&self) -> String {
            let snapshot = match self.state.lock() {
                Ok(guard) => guard.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            };
            snapshot.to_json_string()
        }

        fn send(&self, command: AudioCommand) -> Result<(), String> {
            let generation = self.generation.load(Ordering::Acquire);
            self.send_with_generation(command, generation)
        }

        fn send_with_generation(
            &self,
            command: AudioCommand,
            generation: u64,
        ) -> Result<(), String> {
            if let Some(err) = &self.init_error {
                return Err(format!("headless audio unavailable: {err}"));
            }
            if !self.alive.load(Ordering::Acquire) {
                return Err("headless audio thread stopped".to_owned());
            }
            let Some(tx) = &self.tx else {
                return Err("headless audio unavailable".to_owned());
            };
            let deadline = Instant::now() + AUDIO_COMMAND_TIMEOUT;
            let (reply_tx, reply_rx) = mpsc::channel();
            tx.send(AudioRequest {
                command,
                reply: reply_tx,
                deadline,
                generation,
            })
            .map_err(|_| "headless audio thread stopped".to_owned())?;
            if self.alive.load(Ordering::Acquire) {
                let _ = self.handle.wakeup();
            }
            await_command_reply(&reply_rx, deadline)
        }
    }

    fn audio_thread(
        init_tx: mpsc::SyncSender<Result<(), String>>,
        rx: mpsc::Receiver<AudioRequest>,
        state: Arc<Mutex<AudioStateSnapshot>>,
        alive: Arc<AtomicBool>,
        generation: Arc<AtomicU64>,
        shared_handle: Arc<SharedHandle>,
    ) {
        let handle = match initialize_headless() {
            Ok(handle) => handle,
            Err(err) => {
                alive.store(false, Ordering::Release);
                let _ = init_tx.send(Err(err));
                return;
            }
        };
        shared_handle.install(handle);
        if init_tx.send(Ok(())).is_err() {
            alive.store(false, Ordering::Release);
            shared_handle.teardown();
            return;
        }
        run_event_loop(handle, shared_handle, rx, state, alive, generation);
    }

    pub(super) fn initialize_headless() -> Result<*mut mpv_handle, String> {
        // SAFETY: `mpv_create` returns a new handle or NULL.
        let handle = unsafe { mpv_create() };
        if handle.is_null() {
            return Err("mpv_create returned null".to_owned());
        }
        let result = (|| -> Result<(), String> {
            // SAFETY: configuration calls run before `mpv_initialize` on the
            // newly created handle owned by this thread.
            unsafe {
                for &(name, value) in HEADLESS_AUDIO_OPTIONS {
                    set_option_str(handle, name, value)?;
                }
                let rc = mpv_initialize(handle);
                if rc < 0 {
                    return Err(format!("mpv_initialize failed: {}", error_message(rc)));
                }
                observe_property(handle, PROP_TIME_POS, "time-pos", MPV_FORMAT_DOUBLE);
                observe_property(handle, PROP_DURATION, "duration", MPV_FORMAT_DOUBLE);
                observe_property(handle, PROP_PAUSE, "pause", MPV_FORMAT_FLAG);
                observe_property(handle, PROP_CORE_IDLE, "core-idle", MPV_FORMAT_FLAG);
                observe_property(handle, PROP_VOLUME, "volume", MPV_FORMAT_DOUBLE);
                observe_property(
                    handle,
                    PROP_SAMPLE_RATE,
                    "audio-params/samplerate",
                    MPV_FORMAT_INT64,
                );
                observe_property(
                    handle,
                    PROP_CHANNELS,
                    "audio-params/channel-count",
                    MPV_FORMAT_INT64,
                );
                observe_property(
                    handle,
                    PROP_FORMAT,
                    "audio-params/format",
                    MPV_FORMAT_STRING,
                );
                observe_property(handle, PROP_BITRATE, "audio-bitrate", MPV_FORMAT_INT64);
            }
            Ok(())
        })();
        if let Err(err) = result {
            // SAFETY: the handle is not initialized and owned by this thread.
            unsafe { mpv_terminate_destroy(handle) };
            return Err(err);
        }
        Ok(handle)
    }

    fn run_event_loop(
        handle: *mut mpv_handle,
        shared_handle: Arc<SharedHandle>,
        rx: mpsc::Receiver<AudioRequest>,
        state: Arc<Mutex<AudioStateSnapshot>>,
        alive: Arc<AtomicBool>,
        generation: Arc<AtomicU64>,
    ) {
        let mut runtime = Runtime::with_generation_sink(Some(Arc::clone(&generation)));
        loop {
            while let Ok(request) = rx.try_recv() {
                let active_generation = runtime.active_generation();
                dispatch_request(request, active_generation, Instant::now(), |command| {
                    runtime.handle_command(handle, &state, command)
                });
            }
            // SAFETY: `mpv_wait_event` is called only from this dedicated thread.
            let event_ptr = unsafe { mpv_wait_event(handle, 0.05) };
            if event_ptr.is_null() {
                continue;
            }
            // SAFETY: event pointer is valid until the next `mpv_wait_event`.
            let event = unsafe { &*event_ptr };
            match event.event_id {
                MPV_EVENT_NONE => {}
                MPV_EVENT_SHUTDOWN => break,
                MPV_EVENT_START_FILE
                | MPV_EVENT_FILE_LOADED
                | MPV_EVENT_END_FILE
                | MPV_EVENT_PROPERTY_CHANGE => runtime.handle_event(&state, event),
                _ => {}
            }
        }
        alive.store(false, Ordering::Release);
        // The shared slot is cleared under its lock before destroying the
        // handle, so a racing `wakeup()` can never touch freed memory.
        shared_handle.teardown();
    }

    pub(super) struct Runtime {
        paused: bool,
        core_idle: bool,
        active_generation: Option<u64>,
        /// Shared generation snapshot read by command senders on other threads.
        generation_sink: Option<Arc<AtomicU64>>,
        /// Generation of the most recent load whose `playlist/0/id` was not
        /// assigned yet. Single slot, always overwritten by newer loads.
        latest_loaded_generation: Option<u64>,
        entry_generations: HashMap<i64, u64>,
        current_entry_id: Option<i64>,
    }

    impl Runtime {
        #[cfg(test)]
        pub(super) fn new() -> Self {
            Self::with_generation_sink(None)
        }

        pub(super) fn with_generation_sink(generation_sink: Option<Arc<AtomicU64>>) -> Self {
            Self {
                paused: false,
                core_idle: true,
                active_generation: None,
                generation_sink,
                latest_loaded_generation: None,
                entry_generations: HashMap::new(),
                current_entry_id: None,
            }
        }

        fn publish_generation(&self) {
            if let Some(sink) = &self.generation_sink {
                sink.store(self.active_generation.unwrap_or(0), Ordering::Release);
            }
        }

        pub(super) fn active_generation(&self) -> Option<u64> {
            self.active_generation
        }

        pub(super) fn reset_track_tracking(&mut self) {
            self.active_generation = None;
            self.latest_loaded_generation = None;
            self.entry_generations.clear();
            self.current_entry_id = None;
            self.publish_generation();
        }

        pub(super) fn begin_load_tracking(&mut self, generation_id: u64) {
            self.reset_track_tracking();
            self.active_generation = Some(generation_id);
            self.publish_generation();
        }

        pub(super) fn register_loaded_entry(&mut self, generation_id: u64, entry_id: Option<i64>) {
            match entry_id {
                Some(entry_id) => {
                    self.entry_generations.insert(entry_id, generation_id);
                    self.latest_loaded_generation = None;
                }
                None => {
                    self.latest_loaded_generation = Some(generation_id);
                }
            }
        }

        fn resolve_entry_generation(&mut self, entry_id: i64) -> Option<u64> {
            if let Some(&generation) = self.entry_generations.get(&entry_id) {
                return Some(generation);
            }
            let generation = self.latest_loaded_generation?;
            if self.active_generation != Some(generation) {
                return None;
            }
            self.latest_loaded_generation = None;
            self.entry_generations.insert(entry_id, generation);
            Some(generation)
        }

        pub(super) fn on_start_file(&mut self, entry_id: i64) -> Option<u64> {
            let generation = self.resolve_entry_generation(entry_id)?;
            if self.active_generation == Some(generation) {
                self.current_entry_id = Some(entry_id);
            }
            Some(generation)
        }

        pub(super) fn on_end_file(&mut self, entry_id: i64) -> Option<u64> {
            let ended_generation = self.entry_generations.remove(&entry_id);
            if self.current_entry_id == Some(entry_id) {
                self.current_entry_id = None;
            }
            if ended_generation.is_some() && ended_generation == self.active_generation {
                self.active_generation = None;
                self.publish_generation();
            }
            ended_generation
        }

        pub(super) fn current_entry_generation(&self) -> Option<u64> {
            let entry_id = self.current_entry_id?;
            let generation = *self.entry_generations.get(&entry_id)?;
            (self.active_generation == Some(generation)).then_some(generation)
        }

        fn handle_command(
            &mut self,
            handle: *mut mpv_handle,
            state: &Arc<Mutex<AudioStateSnapshot>>,
            command: AudioCommand,
        ) -> Result<(), String> {
            match command {
                AudioCommand::Load(args) => self.load(handle, state, args),
                AudioCommand::Play => {
                    // SAFETY: called on the dedicated audio thread.
                    unsafe { set_property_str(handle, "pause", "no") }?;
                    self.paused = false;
                    update_state(state, |s| {
                        if s.status == AudioStatus::Paused {
                            s.status = AudioStatus::Playing;
                        }
                    });
                    Ok(())
                }
                AudioCommand::Pause => {
                    // SAFETY: called on the dedicated audio thread.
                    unsafe { set_property_str(handle, "pause", "yes") }?;
                    self.paused = true;
                    update_state(state, |s| {
                        if s.status == AudioStatus::Playing {
                            s.status = AudioStatus::Paused;
                        }
                    });
                    Ok(())
                }
                AudioCommand::Seek(seconds) => {
                    if !seconds.is_finite() {
                        return Err("seek position must be finite".to_owned());
                    }
                    let position = seconds.max(0.0);
                    let text = format!("{position:.3}");
                    // SAFETY: called on the dedicated audio thread.
                    unsafe { run_command(handle, &["seek", &text, "absolute"]) }?;
                    update_state(state, |s| s.position_seconds = position);
                    Ok(())
                }
                AudioCommand::SetVolume(volume) => {
                    let clamped = sanitize_volume(volume)
                        .ok_or_else(|| "volume must be finite".to_owned())?;
                    let text = format!("{clamped:.3}");
                    // SAFETY: called on the dedicated audio thread.
                    unsafe { set_property_str(handle, "volume", &text) }?;
                    update_state(state, |s| s.volume = clamped);
                    Ok(())
                }
                AudioCommand::Stop => {
                    // SAFETY: called on the dedicated audio thread.
                    let result = unsafe { run_command(handle, &["stop"]) };
                    self.reset_track_tracking();
                    update_state(state, |s| s.clear_for_stop());
                    result
                }
            }
        }

        fn load(
            &mut self,
            handle: *mut mpv_handle,
            state: &Arc<Mutex<AudioStateSnapshot>>,
            args: LoadArgs,
        ) -> Result<(), String> {
            self.reset_track_tracking();
            let result = self.apply_load(handle, &args);
            match &result {
                Ok(()) => {
                    // SAFETY: called on the dedicated audio thread.
                    let entry_id = unsafe { get_property_str(handle, "playlist/0/id") }
                        .and_then(|raw| raw.trim().parse::<i64>().ok());
                    self.begin_load_tracking(args.generation_id);
                    self.register_loaded_entry(args.generation_id, entry_id);
                    update_state(state, |s| {
                        s.begin_load(args.generation_id, args.start_seconds)
                    });
                }
                Err(err) => {
                    // SAFETY: called on the dedicated audio thread.
                    let _ = unsafe { run_command(handle, &["stop"]) };
                    update_state(state, |s| {
                        s.fail_load(args.generation_id, args.start_seconds, err.clone())
                    });
                }
            }
            result
        }

        fn apply_load(&self, handle: *mut mpv_handle, args: &LoadArgs) -> Result<(), String> {
            // SAFETY: called on the dedicated audio thread.
            unsafe {
                if args.headers.is_empty() {
                    let _ = set_property_str(handle, "http-header-fields", "");
                } else {
                    set_http_header_fields(handle, &args.headers)?;
                }
                let start = match args.start_seconds {
                    Some(seconds) => format!("{seconds:.3}"),
                    None => "none".to_owned(),
                };
                set_property_str(handle, "start", &start)?;
                set_property_str(handle, "replaygain", args.replaygain.as_str())?;
                run_command(handle, &["loadfile", &args.url, "replace"])?;
            }
            Ok(())
        }

        fn handle_event(&mut self, state: &Arc<Mutex<AudioStateSnapshot>>, event: &mpv_event) {
            match event.event_id {
                MPV_EVENT_START_FILE if !event.data.is_null() => {
                    // SAFETY: `mpv_event_start_file` starts with `playlist_entry_id: i64`.
                    let entry_id = unsafe { *(event.data as *const i64) };
                    self.on_start_file(entry_id);
                }
                MPV_EVENT_FILE_LOADED => {
                    if let Some(generation) = self.current_entry_generation() {
                        let paused = self.paused;
                        update_state(state, |s| s.mark_loaded(generation, paused));
                    }
                }
                MPV_EVENT_END_FILE if !event.data.is_null() => {
                    // SAFETY: `mpv_event_end_file` is valid during this event.
                    let end = unsafe { &*(event.data as *const mpv_event_end_file) };
                    let ended_generation = self.on_end_file(end.playlist_entry_id);
                    update_state(state, |s| {
                        s.apply_end_file(ended_generation, end.reason, end.error);
                    });
                }
                MPV_EVENT_PROPERTY_CHANGE if !event.data.is_null() => {
                    // SAFETY: `mpv_event_property` is valid during this event.
                    let property = unsafe { &*(event.data as *const mpv_event_property) };
                    if property.name.is_null() {
                        return;
                    }
                    // SAFETY: property name is a NUL-terminated string owned by mpv.
                    let name = unsafe { CStr::from_ptr(property.name) }.to_string_lossy();
                    self.apply_property(&name, property, state);
                }
                _ => {}
            }
        }

        pub(super) fn apply_property(
            &mut self,
            name: &str,
            property: &mpv_event_property,
            state: &Arc<Mutex<AudioStateSnapshot>>,
        ) {
            let track_scoped = matches!(
                name,
                "time-pos"
                    | "duration"
                    | "pause"
                    | "core-idle"
                    | "audio-params/samplerate"
                    | "audio-params/channel-count"
                    | "audio-params/format"
                    | "audio-bitrate"
            );
            if track_scoped && self.current_entry_generation().is_none() {
                return;
            }
            let available = !property.data.is_null() && property.format != MPV_FORMAT_NONE;
            match name {
                "time-pos" => {
                    if available && property.format == MPV_FORMAT_DOUBLE {
                        // SAFETY: format is MPV_FORMAT_DOUBLE, data points to f64.
                        let value = unsafe { *(property.data as *const f64) };
                        if value.is_finite() {
                            update_state(state, |s| s.position_seconds = value.max(0.0));
                        }
                    }
                }
                "duration" => {
                    if available && property.format == MPV_FORMAT_DOUBLE {
                        // SAFETY: format is MPV_FORMAT_DOUBLE, data points to f64.
                        let value = unsafe { *(property.data as *const f64) };
                        if value.is_finite() {
                            update_state(state, |s| s.duration_seconds = value.max(0.0));
                        }
                    }
                }
                "pause" => {
                    if available && property.format == MPV_FORMAT_FLAG {
                        // SAFETY: format is MPV_FORMAT_FLAG, data points to c_int.
                        let paused = unsafe { *(property.data as *const c_int) } != 0;
                        self.paused = paused;
                        if !self.core_idle {
                            update_state(state, |s| match s.status {
                                AudioStatus::Playing if paused => s.status = AudioStatus::Paused,
                                AudioStatus::Paused if !paused => s.status = AudioStatus::Playing,
                                _ => {}
                            });
                        }
                    }
                }
                "core-idle" => {
                    if available && property.format == MPV_FORMAT_FLAG {
                        // SAFETY: format is MPV_FORMAT_FLAG, data points to c_int.
                        self.core_idle = unsafe { *(property.data as *const c_int) } != 0;
                    }
                }
                "volume" => {
                    if available && property.format == MPV_FORMAT_DOUBLE {
                        // SAFETY: format is MPV_FORMAT_DOUBLE, data points to f64.
                        let value = unsafe { *(property.data as *const f64) };
                        if let Some(value) = sanitize_volume(value) {
                            update_state(state, |s| s.volume = value);
                        }
                    }
                }
                "audio-params/samplerate" => {
                    let value = if available {
                        readable_i64(property)
                    } else {
                        None
                    };
                    update_state(state, |s| s.sample_rate = value);
                }
                "audio-params/channel-count" => {
                    let value = if available {
                        readable_i64(property)
                    } else {
                        None
                    };
                    update_state(state, |s| s.channels = value);
                }
                "audio-params/format" => {
                    let value = if available {
                        readable_string(property)
                    } else {
                        None
                    };
                    update_state(state, |s| s.format = value);
                }
                "audio-bitrate" => {
                    let value = if available {
                        readable_i64(property)
                    } else {
                        None
                    };
                    update_state(state, |s| s.bitrate = value);
                }
                _ => {}
            }
        }
    }

    fn readable_i64(property: &mpv_event_property) -> Option<i64> {
        if property.format == MPV_FORMAT_INT64 {
            // SAFETY: format is MPV_FORMAT_INT64, data points to i64.
            Some(unsafe { *(property.data as *const i64) })
        } else if property.format == MPV_FORMAT_DOUBLE {
            // SAFETY: format is MPV_FORMAT_DOUBLE, data points to f64.
            let value = unsafe { *(property.data as *const f64) };
            value.is_finite().then_some(value as i64)
        } else {
            None
        }
    }

    fn readable_string(property: &mpv_event_property) -> Option<String> {
        if property.format != MPV_FORMAT_STRING {
            return None;
        }
        // SAFETY: format is MPV_FORMAT_STRING, data points to `char*`.
        let ptr = unsafe { *(property.data as *const *const c_char) };
        if ptr.is_null() {
            return None;
        }
        // SAFETY: mpv provides a NUL-terminated string valid during the event.
        Some(
            unsafe { CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned(),
        )
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
mod backend {
    use std::sync::{Arc, Mutex};

    use super::{AudioStateSnapshot, load_reply};

    pub(super) struct AudioEngine {
        state: Arc<Mutex<AudioStateSnapshot>>,
    }

    impl AudioEngine {
        pub(super) fn new() -> Self {
            Self {
                state: Arc::new(Mutex::new(AudioStateSnapshot::default())),
            }
        }

        pub(super) fn load_json(&self, _args_json: &str) -> String {
            load_reply(Err(
                "headless audio is not supported on this platform".to_owned()
            ))
        }

        pub(super) fn play(&self) -> bool {
            false
        }

        pub(super) fn pause(&self) -> bool {
            false
        }

        pub(super) fn seek(&self, _seconds: f64) -> bool {
            false
        }

        pub(super) fn set_volume(&self, _volume: f64) -> bool {
            false
        }

        pub(super) fn stop(&self) -> bool {
            false
        }

        pub(super) fn state_json(&self) -> String {
            let snapshot = match self.state.lock() {
                Ok(guard) => guard.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            };
            snapshot.to_json_string()
        }
    }
}

static ENGINE: LazyLock<backend::AudioEngine> = LazyLock::new(backend::AudioEngine::new);

/// Headless audio-only playback engine backed by a dedicated `libmpv` instance.
#[module]
pub struct MpvAudio;

#[module]
impl MpvAudio {
    /// Loads a media URL into the headless audio engine (JSON args, returns JSON `{ok, error?}`).
    pub fn load(args_json: String) -> String {
        ENGINE.load_json(&args_json)
    }

    /// Resumes audio playback.
    pub fn play() -> bool {
        ENGINE.play()
    }

    /// Pauses audio playback.
    pub fn pause() -> bool {
        ENGINE.pause()
    }

    /// Seeks to an absolute position in seconds.
    pub fn seek(seconds: f64) -> bool {
        ENGINE.seek(seconds)
    }

    /// Sets the playback volume (clamped to 0..100).
    pub fn set_volume(volume: f64) -> bool {
        ENGINE.set_volume(volume)
    }

    /// Stops playback and clears active track state.
    pub fn stop() -> bool {
        ENGINE.stop()
    }

    /// Returns the current audio playback state snapshot (JSON).
    pub fn get_state() -> String {
        ENGINE.state_json()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MPV_END_FILE_REASON_STOP: i32 = 2;

    #[test]
    fn headless_options_stay_audio_only() {
        let value_of = |name: &str| {
            HEADLESS_AUDIO_OPTIONS
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| *value)
        };
        assert_eq!(value_of("vid"), Some("no"));
        assert_eq!(value_of("vo"), Some("null"));
        assert_eq!(value_of("audio-display"), Some("no"));
        assert_eq!(value_of("gapless-audio"), Some("yes"));
        assert_eq!(value_of("keep-open"), Some("no"));
        assert_eq!(value_of("demuxer-max-bytes"), Some("32MiB"));
        assert_eq!(value_of("network-timeout"), Some("15"));
        assert_eq!(value_of("replaygain"), Some("track"));
        assert_eq!(value_of("config"), Some("no"));
    }

    #[test]
    fn parses_load_args_and_formats_headers() {
        let raw = r#"{
            "url": "  http://127.0.0.1:8096/Audio/1/stream  ",
            "headers": {
                "Authorization": "MediaBrowser Client=\"Nexus\", Token=\"tok-123\"",
                "X-Emby-Token": "abc123",
                "  ": "ignored"
            },
            "generationId": 7,
            "startSeconds": 12.5,
            "replaygain": "Album"
        }"#;
        let args = LoadArgs::parse(raw).expect("valid args");
        assert_eq!(args.url, "http://127.0.0.1:8096/Audio/1/stream");
        assert_eq!(args.generation_id, 7);
        assert_eq!(args.start_seconds, Some(12.5));
        assert_eq!(args.replaygain, ReplayGain::Album);

        let entries = crate::mpv::format_mpv_http_header_entries(&args.headers);
        assert_eq!(entries.len(), 2);
        assert!(entries.contains(
            &"Authorization: MediaBrowser Client=\"Nexus\", Token=\"tok-123\"".to_owned()
        ));
        assert!(entries.contains(&"X-Emby-Token: abc123".to_owned()));
    }

    #[test]
    fn load_args_defaults_and_validation() {
        let minimal = r#"{ "url": "https://example.invalid/track.flac", "generationId": 3 }"#;
        let args = LoadArgs::parse(minimal).expect("minimal args");
        assert_eq!(args.generation_id, 3);
        assert_eq!(args.start_seconds, None);
        assert_eq!(args.replaygain, ReplayGain::Track);
        assert!(args.headers.is_empty());

        assert!(LoadArgs::parse("not json").is_err());
        assert!(LoadArgs::parse(r#"{ "generationId": 1 }"#).is_err());
        assert!(LoadArgs::parse(r#"{ "url": "   ", "generationId": 1 }"#).is_err());
        assert!(LoadArgs::parse(r#"{ "url": "https://x", }"#).is_err());
        assert!(
            LoadArgs::parse(r#"{ "url": "https://x", "generationId": 1, "replaygain": "bogus" }"#)
                .is_err()
        );
        assert!(
            LoadArgs::parse(r#"{ "url": "https://x", "generationId": 1, "headers": [] }"#).is_err()
        );
        assert!(
            LoadArgs::parse(r#"{ "url": "https://x", "generationId": 1, "startSeconds": "5" }"#)
                .is_err()
        );
    }

    #[test]
    fn serializes_state_snapshot() {
        let default_json = AudioStateSnapshot::default().to_json();
        assert_eq!(default_json["status"], "idle");
        assert_eq!(default_json["positionSeconds"].as_f64(), Some(0.0));
        assert_eq!(default_json["durationSeconds"].as_f64(), Some(0.0));
        assert_eq!(default_json["volume"].as_f64(), Some(100.0));
        assert_eq!(default_json["generationId"].as_u64(), Some(0));
        for key in [
            "eofGenerationId",
            "error",
            "sampleRate",
            "channels",
            "format",
            "bitrate",
        ] {
            assert!(default_json[key].is_null(), "{key} should be null");
        }
        assert!(default_json.get("activeGeneration").is_none());

        let mut snapshot = AudioStateSnapshot::default();
        snapshot.begin_load(9, Some(3.5));
        snapshot.mark_loaded(9, false);
        snapshot.position_seconds = 4.25;
        snapshot.duration_seconds = 240.0;
        snapshot.sample_rate = Some(48_000);
        snapshot.channels = Some(2);
        snapshot.format = Some("s16".to_owned());
        snapshot.bitrate = Some(1_536_000);

        let parsed: JsonValue =
            serde_json::from_str(&snapshot.to_json_string()).expect("valid json");
        assert_eq!(parsed["status"], "playing");
        assert_eq!(parsed["positionSeconds"].as_f64(), Some(4.25));
        assert_eq!(parsed["durationSeconds"].as_f64(), Some(240.0));
        assert_eq!(parsed["generationId"].as_u64(), Some(9));
        assert_eq!(parsed["sampleRate"].as_i64(), Some(48_000));
        assert_eq!(parsed["channels"].as_i64(), Some(2));
        assert_eq!(parsed["format"], "s16");
        assert_eq!(parsed["bitrate"].as_i64(), Some(1_536_000));
    }

    #[test]
    fn eof_is_recorded_only_for_active_generation_and_stop_clears_it() {
        let mut snapshot = AudioStateSnapshot::default();
        snapshot.begin_load(7, None);
        assert_eq!(snapshot.status, AudioStatus::Loading);

        // Stale EOF from an older load is ignored.
        assert!(!snapshot.apply_end_file(Some(6), MPV_END_FILE_REASON_EOF, 0));
        assert_eq!(snapshot.eof_generation_id, None);
        assert_eq!(snapshot.status, AudioStatus::Loading);

        // EOF for the active generation is recorded.
        assert!(snapshot.apply_end_file(Some(7), MPV_END_FILE_REASON_EOF, 0));
        assert_eq!(snapshot.eof_generation_id, Some(7));
        assert_eq!(snapshot.status, AudioStatus::Idle);

        // Stop clears error and eof state.
        snapshot.error = Some("boom".to_owned());
        snapshot.eof_generation_id = Some(7);
        snapshot.position_seconds = 33.0;
        snapshot.duration_seconds = 120.0;
        snapshot.clear_for_stop();
        assert_eq!(snapshot.status, AudioStatus::Idle);
        assert_eq!(snapshot.eof_generation_id, None);
        assert_eq!(snapshot.error, None);
        assert_eq!(snapshot.generation_id, 0);
        assert_eq!(snapshot.position_seconds, 0.0);
        assert_eq!(snapshot.duration_seconds, 0.0);
        assert_eq!(snapshot.volume, 100.0);

        // A stale EOF after stop does not set eofGenerationId.
        assert!(!snapshot.apply_end_file(Some(7), MPV_END_FILE_REASON_EOF, 0));
        assert_eq!(snapshot.eof_generation_id, None);

        // Non-EOF stop event does not set EOF for the active generation.
        snapshot.begin_load(8, None);
        assert!(snapshot.apply_end_file(Some(8), MPV_END_FILE_REASON_STOP, 0));
        assert_eq!(snapshot.eof_generation_id, None);
        assert_eq!(snapshot.status, AudioStatus::Idle);
        assert_eq!(snapshot.generation_id, 0);

        // Error end-file for the active generation surfaces the error, not EOF.
        snapshot.begin_load(9, None);
        assert!(snapshot.apply_end_file(Some(9), MPV_END_FILE_REASON_ERROR, -5));
        assert_eq!(snapshot.status, AudioStatus::Error);
        assert!(snapshot.error.is_some());
        assert_eq!(snapshot.eof_generation_id, None);
    }

    #[test]
    fn clamps_volume_to_zero_through_hundred() {
        assert_eq!(sanitize_volume(-10.0), Some(0.0));
        assert_eq!(sanitize_volume(0.0), Some(0.0));
        assert_eq!(sanitize_volume(42.5), Some(42.5));
        assert_eq!(sanitize_volume(100.0), Some(100.0));
        assert_eq!(sanitize_volume(150.0), Some(100.0));
        assert_eq!(sanitize_volume(f64::NAN), None);
        assert_eq!(sanitize_volume(f64::INFINITY), None);
        assert_eq!(sanitize_volume(f64::NEG_INFINITY), None);
    }

    #[cfg(any(target_os = "linux", windows))]
    mod runtime_safety {
        use std::ffi::{CString, c_int};
        use std::sync::{Arc, Mutex};

        use super::super::AudioStateSnapshot;
        use super::super::backend::{Runtime, SharedHandle, initialize_headless};
        use super::super::{AudioStatus, update_state};
        use crate::mpv::ffi::{
            MPV_FORMAT_DOUBLE, MPV_FORMAT_FLAG, MPV_FORMAT_INT64, mpv_event_property,
        };

        fn double_property(name: &CString, value: &f64) -> mpv_event_property {
            mpv_event_property {
                name: name.as_ptr(),
                format: MPV_FORMAT_DOUBLE,
                data: (value as *const f64).cast_mut().cast(),
            }
        }

        fn int_property(name: &CString, value: &i64) -> mpv_event_property {
            mpv_event_property {
                name: name.as_ptr(),
                format: MPV_FORMAT_INT64,
                data: (value as *const i64).cast_mut().cast(),
            }
        }

        fn flag_property(name: &CString, value: &c_int) -> mpv_event_property {
            mpv_event_property {
                name: name.as_ptr(),
                format: MPV_FORMAT_FLAG,
                data: (value as *const c_int).cast_mut().cast(),
            }
        }

        #[test]
        fn rapid_replace_maps_by_entry_id_without_fifo_drift() {
            let mut runtime = Runtime::new();
            runtime.begin_load_tracking(1);
            runtime.register_loaded_entry(1, Some(101));
            runtime.begin_load_tracking(2);
            runtime.register_loaded_entry(2, Some(102));

            // Stale START_FILE from the replaced entry is ignored.
            assert_eq!(runtime.on_start_file(101), None);
            assert_eq!(runtime.current_entry_generation(), None);

            assert_eq!(runtime.on_start_file(102), Some(2));
            assert_eq!(runtime.current_entry_generation(), Some(2));

            // Stale END_FILE from the replaced entry must not clear the active entry.
            assert_eq!(runtime.on_end_file(101), None);
            assert_eq!(runtime.current_entry_generation(), Some(2));

            // END_FILE for the active entry still resolves its generation (EOF not lost).
            assert_eq!(runtime.on_end_file(102), Some(2));
            assert_eq!(runtime.current_entry_generation(), None);
        }

        #[test]
        fn fallback_generation_slot_is_overwritten_by_latest_load() {
            let mut runtime = Runtime::new();
            runtime.begin_load_tracking(1);
            runtime.register_loaded_entry(1, None);
            runtime.begin_load_tracking(2);
            runtime.register_loaded_entry(2, None);

            assert_eq!(runtime.on_start_file(500), Some(2));
            // The single fallback slot was consumed, so a later unmapped start is ignored.
            assert_eq!(runtime.on_start_file(501), None);
        }

        #[test]
        fn stop_mid_load_clears_pending_entry_and_ignores_late_events() {
            let mut runtime = Runtime::new();
            runtime.begin_load_tracking(7);
            runtime.register_loaded_entry(7, Some(701));

            // Stop arrives before START_FILE: late START_FILE must not resurrect the entry.
            runtime.reset_track_tracking();
            assert_eq!(runtime.on_start_file(701), None);
            assert_eq!(runtime.current_entry_generation(), None);

            runtime.begin_load_tracking(8);
            runtime.register_loaded_entry(8, Some(702));
            assert_eq!(runtime.on_start_file(702), Some(8));
            assert_eq!(runtime.current_entry_generation(), Some(8));

            // Stop clears the active entry; its late END_FILE no longer maps to generation 8.
            runtime.reset_track_tracking();
            assert_eq!(runtime.on_end_file(702), None);
            assert_eq!(runtime.current_entry_generation(), None);
        }

        #[test]
        fn stale_track_properties_are_rejected_until_active_start_file() {
            let state = Arc::new(Mutex::new(AudioStateSnapshot::default()));
            update_state(&state, |snapshot| snapshot.begin_load(4, Some(1.5)));

            let mut runtime = Runtime::new();
            runtime.begin_load_tracking(4);
            runtime.register_loaded_entry(4, Some(404));

            let time_name = CString::new("time-pos").expect("valid property name");
            let duration_name = CString::new("duration").expect("valid property name");
            let rate_name = CString::new("audio-params/samplerate").expect("valid property name");
            let pause_name = CString::new("pause").expect("valid property name");
            let volume_name = CString::new("volume").expect("valid property name");

            // Outgoing-track properties before the active START_FILE are ignored.
            let stale_time = 99.0_f64;
            runtime.apply_property(
                "time-pos",
                &double_property(&time_name, &stale_time),
                &state,
            );
            let stale_duration = 123.0_f64;
            runtime.apply_property(
                "duration",
                &double_property(&duration_name, &stale_duration),
                &state,
            );
            let stale_rate = 48_000_i64;
            runtime.apply_property(
                "audio-params/samplerate",
                &int_property(&rate_name, &stale_rate),
                &state,
            );
            let stale_pause: c_int = 1;
            runtime.apply_property("pause", &flag_property(&pause_name, &stale_pause), &state);
            let snapshot = state.lock().expect("state lock").clone();
            assert_eq!(snapshot.position_seconds, 1.5);
            assert_eq!(snapshot.duration_seconds, 0.0);
            assert_eq!(snapshot.sample_rate, None);
            assert_eq!(snapshot.status, AudioStatus::Loading);

            // Once the active entry starts, its properties apply.
            assert_eq!(runtime.on_start_file(404), Some(4));
            let live_time = 42.25_f64;
            runtime.apply_property("time-pos", &double_property(&time_name, &live_time), &state);
            let live_duration = 180.0_f64;
            runtime.apply_property(
                "duration",
                &double_property(&duration_name, &live_duration),
                &state,
            );
            let live_rate = 44_100_i64;
            runtime.apply_property(
                "audio-params/samplerate",
                &int_property(&rate_name, &live_rate),
                &state,
            );
            let snapshot = state.lock().expect("state lock").clone();
            assert_eq!(snapshot.position_seconds, 42.25);
            assert_eq!(snapshot.duration_seconds, 180.0);
            assert_eq!(snapshot.sample_rate, Some(44_100));

            // After END_FILE, stale outgoing properties are rejected again.
            assert_eq!(runtime.on_end_file(404), Some(4));
            let trailing_time = 777.0_f64;
            runtime.apply_property(
                "time-pos",
                &double_property(&time_name, &trailing_time),
                &state,
            );
            assert_eq!(state.lock().expect("state lock").position_seconds, 42.25);

            // Global volume changes are still accepted while no track is active.
            let volume = 55.0_f64;
            runtime.apply_property("volume", &double_property(&volume_name, &volume), &state);
            assert_eq!(state.lock().expect("state lock").volume, 55.0);
        }

        #[test]
        fn expired_or_stale_pause_is_dropped_before_touching_newer_generation() {
            use std::sync::atomic::{AtomicU64, Ordering};
            use std::sync::mpsc;
            use std::time::{Duration, Instant};

            use super::super::{
                AUDIO_COMMAND_EXPIRED, AUDIO_COMMAND_STALE, AudioCommand, AudioRequest,
                await_command_reply, dispatch_request,
            };

            // Controlled blocking worker: it dequeues a request, waits for the
            // test gate, then performs the real expiry/generation check.
            let active_generation = Arc::new(AtomicU64::new(1));
            let executed = Arc::new(Mutex::new(Vec::<u64>::new()));
            let (request_tx, request_rx) = mpsc::channel::<AudioRequest>();
            let (gate_tx, gate_rx) = mpsc::channel::<()>();
            let (ready_tx, ready_rx) = mpsc::channel::<()>();
            let worker_generation = Arc::clone(&active_generation);
            let worker_executed = Arc::clone(&executed);
            let worker = std::thread::spawn(move || {
                while let Ok(request) = request_rx.recv() {
                    ready_tx.send(()).unwrap();
                    gate_rx.recv().unwrap();
                    let generation = request.generation;
                    let active = Some(worker_generation.load(Ordering::Acquire));
                    let executed = Arc::clone(&worker_executed);
                    dispatch_request(request, active, Instant::now(), move |command| {
                        if matches!(command, AudioCommand::Pause) {
                            executed.lock().unwrap().push(generation);
                        }
                        Ok(())
                    });
                }
            });

            let new_request = |command: AudioCommand,
                               generation: u64,
                               deadline: Instant|
             -> (AudioRequest, mpsc::Receiver<Result<(), String>>) {
                let (reply, reply_rx) = mpsc::channel();
                (
                    AudioRequest {
                        command,
                        reply,
                        deadline,
                        generation,
                    },
                    reply_rx,
                )
            };

            // Old generation pause is dequeued while the worker is blocked past
            // its deadline; a new load is then active. It must neither apply to
            // the new generation nor report success.
            let (stale_pause, stale_reply) = new_request(
                AudioCommand::Pause,
                1,
                Instant::now() + Duration::from_millis(30),
            );
            request_tx.send(stale_pause).unwrap();
            ready_rx.recv().unwrap();
            std::thread::sleep(Duration::from_millis(60));
            active_generation.store(2, Ordering::Release);
            gate_tx.send(()).unwrap();
            let error = stale_reply.recv().unwrap().unwrap_err();
            assert!(error.contains(AUDIO_COMMAND_EXPIRED), "{error}");

            // An unexpired request for the old generation is rejected as stale.
            let (old_generation_pause, old_reply) = new_request(
                AudioCommand::Pause,
                1,
                Instant::now() + Duration::from_secs(5),
            );
            request_tx.send(old_generation_pause).unwrap();
            ready_rx.recv().unwrap();
            gate_tx.send(()).unwrap();
            let error = old_reply.recv().unwrap().unwrap_err();
            assert!(error.contains(AUDIO_COMMAND_STALE), "{error}");

            // The active generation's pause still executes.
            let (current_pause, current_reply) = new_request(
                AudioCommand::Pause,
                2,
                Instant::now() + Duration::from_secs(5),
            );
            request_tx.send(current_pause).unwrap();
            ready_rx.recv().unwrap();
            gate_tx.send(()).unwrap();
            assert!(current_reply.recv().unwrap().is_ok());
            assert_eq!(*executed.lock().unwrap(), vec![2]);
            drop(request_tx);
            worker.join().unwrap();

            // A caller timeout reports an explicit error while the state
            // snapshot remains independently readable.
            let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
            let timeout =
                await_command_reply(&reply_rx, Instant::now() + Duration::from_millis(20))
                    .unwrap_err();
            assert!(timeout.contains("timed out"), "{timeout}");
            assert!(timeout.contains("getState"), "{timeout}");
            drop(reply_tx);
            let snapshot = AudioStateSnapshot::default().to_json_string();
            assert!(serde_json::from_str::<serde_json::Value>(&snapshot).is_ok());
        }

        #[test]
        fn wakeup_after_teardown_is_a_safe_noop() {
            #[cfg(target_os = "linux")]
            crate::mpv::ensure_c_numeric_locale();
            let raw = initialize_headless().expect("headless mpv initializes");
            let shared = SharedHandle::new();
            shared.install(raw);
            assert!(shared.wakeup());
            shared.teardown();
            assert!(!shared.wakeup());
            shared.teardown();
            assert!(!shared.wakeup());
        }

        #[test]
        fn concurrent_wakeup_and_teardown_does_not_use_freed_handle() {
            #[cfg(target_os = "linux")]
            crate::mpv::ensure_c_numeric_locale();
            let raw = initialize_headless().expect("headless mpv initializes");
            let shared = Arc::new(SharedHandle::new());
            shared.install(raw);
            let waker_shared = Arc::clone(&shared);
            let waker = std::thread::spawn(move || {
                let mut delivered = 0usize;
                for _ in 0..2_000 {
                    if !waker_shared.wakeup() {
                        break;
                    }
                    delivered += 1;
                }
                delivered
            });
            shared.teardown();
            let delivered = waker.join().expect("waker thread must not panic");
            assert!(delivered <= 2_000);
            assert!(!shared.wakeup());
        }
    }
}
