//! Headless audio-only `libmpv` engine for the music library (`MpvAudio` nshm).
//!
//! A single lazily-created headless `mpv_handle` runs on its own dedicated
//! background thread, fully independent from the video playback surfaces.
//! All video paths are disabled (`vid=no`, `vo=null`, `audio-display=no`) so
//! embedded album art can never open a window.

use std::sync::{Arc, LazyLock, Mutex};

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
            Some(JsonValue::String(raw)) => ReplayGain::parse(raw)
                .ok_or_else(|| format!("invalid `replaygain`: {raw}"))?,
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
}

#[cfg(any(target_os = "linux", windows))]
mod backend {
    use std::collections::{HashMap, VecDeque};
    use std::ffi::{CStr, c_char, c_int};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use super::{
        AudioCommand, AudioRequest, AudioStateSnapshot, AudioStatus, HEADLESS_AUDIO_OPTIONS,
        LoadArgs, load_reply, sanitize_volume, update_state,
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

    struct MpvHandle(*mut mpv_handle);
    // SAFETY: libmpv handles are thread-safe for `mpv_wakeup`; every other
    // function on the handle is called only from the dedicated audio thread.
    unsafe impl Send for MpvHandle {}
    unsafe impl Sync for MpvHandle {}

    impl MpvHandle {
        fn wakeup(&self) {
            // SAFETY: the handle is alive while the audio thread is running;
            // `alive` is checked by the caller before waking up.
            unsafe { mpv_wakeup(self.0) };
        }
    }

    pub(super) struct AudioEngine {
        state: Arc<Mutex<AudioStateSnapshot>>,
        handle: Option<MpvHandle>,
        tx: Option<mpsc::Sender<AudioRequest>>,
        alive: Arc<AtomicBool>,
        init_error: Option<String>,
    }

    impl AudioEngine {
        pub(super) fn new() -> Self {
            #[cfg(target_os = "linux")]
            mpv::ensure_c_numeric_locale();

            let state = Arc::new(Mutex::new(AudioStateSnapshot::default()));
            let alive = Arc::new(AtomicBool::new(true));
            let (init_tx, init_rx) = mpsc::sync_channel::<Result<MpvHandle, String>>(1);
            let (tx, rx) = mpsc::channel::<AudioRequest>();
            let thread_state = Arc::clone(&state);
            let thread_alive = Arc::clone(&alive);

            let spawned = std::thread::Builder::new()
                .name("nexus-mpv-audio".to_owned())
                .spawn(move || audio_thread(init_tx, rx, thread_state, thread_alive));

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
                    handle: None,
                    tx: None,
                    alive,
                    init_error: Some(message),
                };
            }

            match init_rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(handle)) => Self {
                    state,
                    handle: Some(handle),
                    tx: Some(tx),
                    alive,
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
                        handle: None,
                        tx: None,
                        alive,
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
                        handle: None,
                        tx: None,
                        alive,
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
            load_reply(self.send(AudioCommand::Load(args)))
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
            if let Some(err) = &self.init_error {
                return Err(format!("headless audio unavailable: {err}"));
            }
            if !self.alive.load(Ordering::Acquire) {
                return Err("headless audio thread stopped".to_owned());
            }
            let Some(tx) = &self.tx else {
                return Err("headless audio unavailable".to_owned());
            };
            let (reply_tx, reply_rx) = mpsc::channel();
            tx.send(AudioRequest {
                command,
                reply: reply_tx,
            })
            .map_err(|_| "headless audio thread stopped".to_owned())?;
            if let Some(handle) = &self.handle
                && self.alive.load(Ordering::Acquire)
            {
                handle.wakeup();
            }
            match reply_rx.recv_timeout(Duration::from_secs(5)) {
                Ok(result) => result,
                Err(_) => Err("headless audio thread did not respond".to_owned()),
            }
        }
    }

    fn audio_thread(
        init_tx: mpsc::SyncSender<Result<MpvHandle, String>>,
        rx: mpsc::Receiver<AudioRequest>,
        state: Arc<Mutex<AudioStateSnapshot>>,
        alive: Arc<AtomicBool>,
    ) {
        let handle = match initialize_headless() {
            Ok(handle) => handle,
            Err(err) => {
                alive.store(false, Ordering::Release);
                let _ = init_tx.send(Err(err));
                return;
            }
        };
        if init_tx.send(Ok(MpvHandle(handle))).is_err() {
            alive.store(false, Ordering::Release);
            // SAFETY: the handle was just created on this thread and is unused.
            unsafe { mpv_terminate_destroy(handle) };
            return;
        }
        run_event_loop(handle, rx, state, alive);
    }

    fn initialize_headless() -> Result<*mut mpv_handle, String> {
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
        rx: mpsc::Receiver<AudioRequest>,
        state: Arc<Mutex<AudioStateSnapshot>>,
        alive: Arc<AtomicBool>,
    ) {
        let mut runtime = Runtime::new();
        loop {
            while let Ok(request) = rx.try_recv() {
                let result = runtime.handle_command(handle, &state, request.command);
                let _ = request.reply.send(result);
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
        // SAFETY: mpv requested shutdown; this thread is done with the handle.
        unsafe { mpv_terminate_destroy(handle) };
    }

    struct Runtime {
        paused: bool,
        core_idle: bool,
        pending_start_generations: VecDeque<u64>,
        entry_generations: HashMap<i64, u64>,
        current_entry_id: Option<i64>,
    }

    impl Runtime {
        fn new() -> Self {
            Self {
                paused: false,
                core_idle: true,
                pending_start_generations: VecDeque::new(),
                entry_generations: HashMap::new(),
                current_entry_id: None,
            }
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
                    let clamped =
                        sanitize_volume(volume).ok_or_else(|| "volume must be finite".to_owned())?;
                    let text = format!("{clamped:.3}");
                    // SAFETY: called on the dedicated audio thread.
                    unsafe { set_property_str(handle, "volume", &text) }?;
                    update_state(state, |s| s.volume = clamped);
                    Ok(())
                }
                AudioCommand::Stop => {
                    // SAFETY: called on the dedicated audio thread.
                    let result = unsafe { run_command(handle, &["stop"]) };
                    self.current_entry_id = None;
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
            let result = self.apply_load(handle, &args);
            match &result {
                Ok(()) => {
                    self.pending_start_generations.push_back(args.generation_id);
                    update_state(state, |s| s.begin_load(args.generation_id, args.start_seconds));
                }
                Err(err) => {
                    // SAFETY: called on the dedicated audio thread.
                    let _ = unsafe { run_command(handle, &["stop"]) };
                    self.current_entry_id = None;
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
                run_command(handle, &["loadfile", &args.url])?;
            }
            Ok(())
        }

        fn handle_event(
            &mut self,
            state: &Arc<Mutex<AudioStateSnapshot>>,
            event: &mpv_event,
        ) {
            match event.event_id {
                MPV_EVENT_START_FILE if !event.data.is_null() => {
                    // SAFETY: `mpv_event_start_file` starts with `playlist_entry_id: i64`.
                    let entry_id = unsafe { *(event.data as *const i64) };
                    if let Some(generation) = self.pending_start_generations.pop_front() {
                        self.entry_generations.insert(entry_id, generation);
                    }
                    self.current_entry_id = Some(entry_id);
                }
                MPV_EVENT_FILE_LOADED => {
                    let generation = self
                        .current_entry_id
                        .and_then(|entry_id| self.entry_generations.get(&entry_id).copied());
                    if let Some(generation) = generation {
                        let paused = self.paused;
                        update_state(state, |s| s.mark_loaded(generation, paused));
                    }
                }
                MPV_EVENT_END_FILE if !event.data.is_null() => {
                    // SAFETY: `mpv_event_end_file` is valid during this event.
                    let end = unsafe { &*(event.data as *const mpv_event_end_file) };
                    let ended_generation = self.entry_generations.remove(&end.playlist_entry_id);
                    if self.current_entry_id == Some(end.playlist_entry_id) {
                        self.current_entry_id = None;
                    }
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

        fn apply_property(
            &mut self,
            name: &str,
            property: &mpv_event_property,
            state: &Arc<Mutex<AudioStateSnapshot>>,
        ) {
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
        Some(unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned())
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
            load_reply(Err("headless audio is not supported on this platform".to_owned()))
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
            LoadArgs::parse(r#"{ "url": "https://x", "generationId": 1, "headers": [] }"#)
                .is_err()
        );
        assert!(
            LoadArgs::parse(
                r#"{ "url": "https://x", "generationId": 1, "startSeconds": "5" }"#
            )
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
}
