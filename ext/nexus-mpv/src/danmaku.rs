//! Cross-platform monotonic-clock danmaku layout & lane collision engine.
//!
//! Never polls JS every frame: Rust holds a monotonic clock anchor synced only on
//! discrete playback transitions (seek, pause/resume, rate change, or drift correction),
//! enabling smooth 120Hz / 144Hz / 240Hz rendering on both Linux and Windows.

use std::sync::Arc;
use std::time::Instant;

use serde_json::Value as JsonValue;

pub(crate) const CLOCK_DRIFT_RESYNC_SEC: f64 = 0.25;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DanmakuMode {
    Scroll,
    Top,
    Bottom,
}

impl DanmakuMode {
    fn from_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "top" => Self::Top,
            "bottom" => Self::Bottom,
            _ => Self::Scroll,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct DanmakuItem {
    #[cfg_attr(not(test), allow(dead_code))]
    pub id: u64,
    pub time_sec: f64,
    pub mode: DanmakuMode,
    pub color_rgb: u32,
    pub text: Arc<str>,
    pub font_size: f32,
}

const FIXED_DURATION_SEC: f64 = 4.5;
pub(crate) const TOP_PAD: f32 = 12.0;
const STROKE_LINE_PAD: f32 = 12.0;
const SUBTITLE_SAFE_MARGIN: f32 = 48.0;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct DanmakuStats {
    pub load_count: u64,
    pub seek_count: u64,
    pub active_count: usize,
    pub dropped_max_screen: u64,
    pub dropped_no_lane: u64,
    pub dropped_blocked: u64,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct LayoutMetrics {
    pub line_height: f32,
    pub area_bottom: f32,
    pub total_lanes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LayoutSignature {
    viewport_w_px: u32,
    viewport_h_px: u32,
    font_scale_tenths: u32,
    speed_tenths: u32,
    area_ratio_hundredths: u32,
    offset_ms: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct DanmakuConfig {
    pub enabled: bool,
    pub opacity: f32,
    pub font_scale: f32,
    pub speed_px_per_sec: f32,
    pub area_ratio: f32,
    pub max_on_screen: usize,
    pub offset_sec: f64,
    pub blocked_keywords: Vec<String>,
    blocked_revision: u64,
}

impl Default for DanmakuConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            opacity: 0.88,
            font_scale: 1.0,
            speed_px_per_sec: 220.0,
            area_ratio: 0.5,
            max_on_screen: 80,
            offset_sec: 0.0,
            blocked_keywords: Vec::new(),
            blocked_revision: 0,
        }
    }
}

impl DanmakuConfig {
    pub(crate) fn apply_json(&mut self, value: &JsonValue) {
        if let Some(v) = value.get("enabled").and_then(JsonValue::as_bool) {
            self.enabled = v;
        }
        if let Some(v) = value.get("opacity").and_then(JsonValue::as_f64)
            && v.is_finite()
        {
            self.opacity = (v as f32).clamp(0.1, 1.0);
        }
        if let Some(v) = value.get("fontScale").and_then(JsonValue::as_f64)
            && v.is_finite()
        {
            self.font_scale = (v as f32).clamp(0.5, 2.5);
        }
        if let Some(v) = value.get("speedPxPerSec").and_then(JsonValue::as_f64)
            && v.is_finite()
        {
            self.speed_px_per_sec = (v as f32).clamp(60.0, 600.0);
        }
        if let Some(v) = value.get("areaRatio").and_then(JsonValue::as_f64)
            && v.is_finite()
        {
            self.area_ratio = (v as f32).clamp(0.1, 1.0);
        }
        if let Some(v) = value.get("maxOnScreen").and_then(JsonValue::as_u64) {
            self.max_on_screen = (v as usize).clamp(10, 300);
        }
        if let Some(v) = value.get("offsetSec").and_then(JsonValue::as_f64)
            && v.is_finite()
        {
            self.offset_sec = v.clamp(-30.0, 30.0);
        }
        if let Some(arr) = value.get("blockedKeywords").and_then(JsonValue::as_array) {
            let mut next = Vec::with_capacity(arr.len());
            for kw in arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_lowercase()))
                .filter(|s| !s.is_empty())
            {
                if !next.contains(&kw) {
                    next.push(kw);
                }
            }
            if next != self.blocked_keywords {
                self.blocked_keywords = next;
                self.blocked_revision = self.blocked_revision.wrapping_add(1);
            }
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct MonotonicClock {
    anchor_media_sec: f64,
    anchor_instant: Instant,
    rate: f64,
    paused: bool,
}

impl Default for MonotonicClock {
    fn default() -> Self {
        Self {
            anchor_media_sec: 0.0,
            anchor_instant: Instant::now(),
            rate: 1.0,
            paused: true,
        }
    }
}

impl MonotonicClock {
    pub(crate) fn now_sec(&self, now: Instant) -> f64 {
        if self.paused {
            return self.anchor_media_sec.max(0.0);
        }
        let elapsed = now
            .saturating_duration_since(self.anchor_instant)
            .as_secs_f64();
        (self.anchor_media_sec + elapsed * self.rate).max(0.0)
    }

    pub(crate) fn sync(&mut self, media_sec: f64, paused: bool, rate: f64, now: Instant) {
        self.anchor_media_sec = if media_sec.is_finite() && media_sec >= 0.0 {
            media_sec
        } else {
            0.0
        };
        self.anchor_instant = now;
        self.paused = paused;
        self.rate = if rate.is_finite() && rate > 0.0 {
            rate.clamp(0.25, 4.0)
        } else {
            1.0
        };
    }

    /// Re-anchors the clock only on discrete state transitions (seek, pause/resume, rate
    /// change) or when measured drift exceeds `drift_threshold_sec`, preventing periodic
    /// `time-pos` reports from introducing 5Hz jitter into high-refresh rendering.
    pub(crate) fn sync_if_needed(
        &mut self,
        media_sec: f64,
        paused: bool,
        rate: f64,
        is_seek: bool,
        now: Instant,
        drift_threshold_sec: f64,
    ) -> bool {
        let clamped_sec = if media_sec.is_finite() && media_sec >= 0.0 {
            media_sec
        } else {
            0.0
        };
        let clamped_rate = if rate.is_finite() && rate > 0.0 {
            rate.clamp(0.25, 4.0)
        } else {
            1.0
        };

        let discrete_change =
            is_seek || paused != self.paused || (clamped_rate - self.rate).abs() > 1e-4;
        let drifted = if paused {
            (clamped_sec - self.anchor_media_sec).abs() > 1e-3
        } else {
            (self.now_sec(now) - clamped_sec).abs() > drift_threshold_sec
        };

        if !discrete_change && !drifted {
            return false;
        }
        self.sync(clamped_sec, paused, clamped_rate, now);
        true
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.paused
    }

    pub(crate) fn rate(&self) -> f64 {
        self.rate
    }
}

#[derive(Debug, Clone)]
struct ActiveComment {
    item_idx: usize,
    row: usize,
    spawn_time: f64,
    duration: f64,
    width_px: f32,
}

#[derive(Debug, Clone)]
pub(crate) struct VisibleDanmaku {
    #[cfg(test)]
    pub id: u64,
    pub text: Arc<str>,
    pub color_rgb: u32,
    pub font_size: f32,
    pub x: f32,
    pub y: f32,
    pub opacity: f32,
}

pub(crate) struct DanmakuEngine {
    pub config: DanmakuConfig,
    pub clock: MonotonicClock,
    items: Vec<DanmakuItem>,
    cursor: usize,
    active: Vec<ActiveComment>,
    last_media_sec: f64,
    last_viewport: (f32, f32),
    last_layout: Option<LayoutSignature>,
    pending_seek: Option<f64>,
    applied_blocked_revision: u64,
    stats: DanmakuStats,
}

impl Default for DanmakuEngine {
    fn default() -> Self {
        Self {
            config: DanmakuConfig::default(),
            clock: MonotonicClock::default(),
            items: Vec::new(),
            cursor: 0,
            active: Vec::new(),
            last_media_sec: 0.0,
            last_viewport: (0.0, 0.0),
            last_layout: None,
            pending_seek: None,
            applied_blocked_revision: 0,
            stats: DanmakuStats::default(),
        }
    }
}

impl DanmakuEngine {
    fn effective_time(&self, media_sec: f64) -> f64 {
        media_sec - self.config.offset_sec
    }

    fn has_real_viewport(&self) -> bool {
        self.last_viewport.0 > 1.0 && self.last_viewport.1 > 1.0
    }

    fn layout_signature(&self, viewport_w: f32, viewport_h: f32) -> LayoutSignature {
        LayoutSignature {
            viewport_w_px: viewport_w.round().max(0.0) as u32,
            viewport_h_px: viewport_h.round().max(0.0) as u32,
            font_scale_tenths: (self.config.font_scale * 10.0).round() as u32,
            speed_tenths: (self.config.speed_px_per_sec * 10.0).round() as u32,
            area_ratio_hundredths: (self.config.area_ratio * 100.0).round() as u32,
            offset_ms: (self.config.offset_sec * 1000.0).round() as i64,
        }
    }

    pub(crate) fn layout_metrics(&self, viewport_h: f32) -> LayoutMetrics {
        let line_height = (36.0 * self.config.font_scale + STROKE_LINE_PAD).max(24.0);
        let subtitle_safe_margin = if self.config.area_ratio >= 0.95 {
            SUBTITLE_SAFE_MARGIN
        } else {
            0.0
        };
        let area_bottom = (viewport_h * self.config.area_ratio)
            .min((viewport_h - subtitle_safe_margin).max(TOP_PAD));
        let usable_h = (area_bottom - TOP_PAD).max(line_height);
        let total_lanes = (usable_h / line_height).floor().max(1.0) as usize;
        LayoutMetrics {
            line_height,
            area_bottom,
            total_lanes,
        }
    }

    pub(crate) fn apply_config_json(&mut self, value: &JsonValue) {
        self.config.apply_json(value);
        self.sync_blocked_filter_if_changed();
    }

    pub(crate) fn sync_clock(
        &mut self,
        media_sec: f64,
        paused: bool,
        rate: f64,
        is_seek: bool,
        now: Instant,
    ) -> bool {
        let changed = self.clock.sync_if_needed(
            media_sec,
            paused,
            rate,
            is_seek,
            now,
            CLOCK_DRIFT_RESYNC_SEC,
        );
        if is_seek {
            self.seek_to(media_sec);
            return true;
        }
        changed
    }

    fn sync_blocked_filter_if_changed(&mut self) {
        if self.applied_blocked_revision == self.config.blocked_revision {
            return;
        }
        self.applied_blocked_revision = self.config.blocked_revision;
        self.prune_blocked_active();
    }

    fn prune_blocked_active(&mut self) {
        if self.config.blocked_keywords.is_empty() || self.active.is_empty() {
            return;
        }
        let keywords = &self.config.blocked_keywords;
        let items = &self.items;
        let before = self.active.len();
        self.active
            .retain(|c| !text_matches_keywords(&items[c.item_idx].text, keywords));
        self.stats.dropped_blocked += (before - self.active.len()) as u64;
    }

    fn try_spawn_item(
        &mut self,
        item_idx: usize,
        spawn_now: f64,
        viewport_w: f32,
        total_lanes: usize,
        min_end_sec: Option<f64>,
    ) {
        if self.active.len() >= self.config.max_on_screen {
            self.stats.dropped_max_screen += 1;
            return;
        }
        if self.is_blocked(&self.items[item_idx].text) {
            self.stats.dropped_blocked += 1;
            return;
        }

        let item = &self.items[item_idx];
        let item_time = item.time_sec;
        let scaled_font = item.font_size * self.config.font_scale;
        let est_width = estimate_text_width(&item.text, scaled_font);

        match item.mode {
            DanmakuMode::Scroll => {
                let speed = self.config.speed_px_per_sec.max(60.0);
                let duration = ((viewport_w + est_width) / speed) as f64;
                if let Some(min_end) = min_end_sec
                    && item_time + duration < min_end
                {
                    return;
                }
                if let Some(row) =
                    self.find_scroll_row(total_lanes, viewport_w, est_width, spawn_now, duration)
                {
                    self.active.push(ActiveComment {
                        item_idx,
                        row,
                        spawn_time: item_time,
                        duration,
                        width_px: est_width,
                    });
                } else {
                    self.stats.dropped_no_lane += 1;
                }
            }
            DanmakuMode::Top | DanmakuMode::Bottom => {
                let duration = FIXED_DURATION_SEC;
                if let Some(min_end) = min_end_sec
                    && item_time + duration < min_end
                {
                    return;
                }
                if let Some(row) = self.find_fixed_row(item.mode, total_lanes, spawn_now) {
                    self.active.push(ActiveComment {
                        item_idx,
                        row,
                        spawn_time: item_time,
                        duration,
                        width_px: est_width,
                    });
                } else {
                    self.stats.dropped_no_lane += 1;
                }
            }
        }
    }

    pub(crate) fn load_json(&mut self, value: &JsonValue) -> usize {
        self.stats.load_count += 1;
        self.active.clear();
        self.cursor = 0;
        self.last_media_sec = 0.0;
        self.last_layout = None;
        self.pending_seek = None;
        let Some(arr) = value.as_array() else {
            self.items.clear();
            return 0;
        };

        let mut parsed = Vec::with_capacity(arr.len());
        for (idx, row) in arr.iter().enumerate() {
            let Some(text) = row.get("text").and_then(JsonValue::as_str) else {
                continue;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let time_sec = row.get("time").and_then(JsonValue::as_f64).unwrap_or(0.0);
            if !time_sec.is_finite() || time_sec < 0.0 {
                continue;
            }
            let mode = row
                .get("mode")
                .and_then(JsonValue::as_str)
                .map(DanmakuMode::from_str)
                .unwrap_or(DanmakuMode::Scroll);
            let color_rgb = row
                .get("color")
                .and_then(JsonValue::as_u64)
                .map(|c| (c & 0x00FF_FFFF) as u32)
                .unwrap_or(0x00FF_FFFF);
            let font_size = row
                .get("fontSize")
                .and_then(JsonValue::as_f64)
                .map(|s| (s as f32).clamp(12.0, 64.0))
                .unwrap_or(24.0);
            parsed.push(DanmakuItem {
                id: (idx as u64) + 1,
                time_sec,
                mode,
                color_rgb,
                text: Arc::from(trimmed),
                font_size,
            });
        }
        // Source IDs preserve input order when comments share a timestamp.
        parsed.sort_unstable_by(|a, b| {
            a.time_sec
                .total_cmp(&b.time_sec)
                .then_with(|| a.id.cmp(&b.id))
        });
        let count = parsed.len();
        self.items = parsed;
        count
    }

    pub(crate) fn clear(&mut self) {
        self.items.clear();
        self.active.clear();
        self.cursor = 0;
        self.last_media_sec = 0.0;
        self.last_layout = None;
        self.pending_seek = None;
    }

    pub(crate) fn seek_to(&mut self, media_sec: f64) {
        let raw_sec = media_sec.max(0.0);
        if !self.has_real_viewport() {
            // Defer lane assignment until the first frame provides actual logical bounds.
            self.active.clear();
            self.cursor = 0;
            self.last_media_sec = self.effective_time(raw_sec);
            self.last_layout = None;
            self.pending_seek = Some(raw_sec);
            return;
        }
        self.seek_to_with_viewport(raw_sec, self.last_viewport.0, self.last_viewport.1);
    }

    fn seek_to_with_viewport(&mut self, raw_sec: f64, vw: f32, vh: f32) {
        self.stats.seek_count += 1;
        self.pending_seek = None;
        self.active.clear();
        let effective_sec = self.effective_time(raw_sec);
        self.last_media_sec = effective_sec;
        self.last_layout = Some(self.layout_signature(vw, vh));
        if self.items.is_empty() {
            self.cursor = 0;
            return;
        }

        if effective_sec < 0.0 {
            self.cursor = 0;
            return;
        }

        let speed = self.config.speed_px_per_sec.max(60.0);
        let max_scroll_duration = f64::from((vw + 1200.0) / speed).clamp(6.0, 25.0);
        let lookback_window = FIXED_DURATION_SEC.max(max_scroll_duration);
        let lookback_start = (effective_sec - lookback_window).max(0.0);

        self.cursor = self
            .items
            .partition_point(|item| item.time_sec < lookback_start);

        let metrics = self.layout_metrics(vh);
        while self.cursor < self.items.len() {
            let item_time = self.items[self.cursor].time_sec;
            if item_time > effective_sec {
                break;
            }
            let item_idx = self.cursor;
            self.cursor += 1;
            self.try_spawn_item(
                item_idx,
                item_time,
                vw,
                metrics.total_lanes,
                Some(effective_sec),
            );
        }
    }

    pub(crate) fn has_items(&self) -> bool {
        !self.items.is_empty()
    }

    pub(crate) fn has_active(&self) -> bool {
        !self.active.is_empty()
    }

    #[allow(dead_code)]
    pub(crate) fn stats(&self) -> DanmakuStats {
        DanmakuStats {
            active_count: self.active.len(),
            ..self.stats
        }
    }

    pub(crate) fn next_wake_delay_ms(&self, now: Instant) -> Option<u64> {
        if !self.config.enabled || !self.has_items() || self.clock.is_paused() {
            return None;
        }
        if self.has_active() || self.pending_seek.is_some() {
            return Some(0);
        }
        let next_item = self.items.get(self.cursor)?;
        let eff = self.effective_time(self.clock.now_sec(now));
        let delta_sec = (next_item.time_sec - eff).max(0.0);
        if delta_sec <= 0.0 {
            return Some(0);
        }
        let real_sec = delta_sec / self.clock.rate().max(0.25);
        let ms = (real_sec * 1000.0).ceil() as u64;
        Some(ms.clamp(16, 60_000))
    }

    fn is_blocked(&self, text: &str) -> bool {
        text_matches_keywords(text, &self.config.blocked_keywords)
    }

    /// Advances layout to `now` and returns all visible danmaku positioned for `(viewport_w, viewport_h)`.
    pub(crate) fn step(
        &mut self,
        viewport_w: f32,
        viewport_h: f32,
        now: Instant,
    ) -> Vec<VisibleDanmaku> {
        if !self.config.enabled || self.items.is_empty() || viewport_w <= 1.0 || viewport_h <= 1.0 {
            return Vec::new();
        }

        self.last_viewport = (viewport_w, viewport_h);

        let raw_media_sec = self.clock.now_sec(now);
        let effective_sec = self.effective_time(raw_media_sec);

        let sig = self.layout_signature(viewport_w, viewport_h);
        let layout_changed = self.last_layout.is_some_and(|prev| prev != sig);
        let had_pending_seek = self.pending_seek.take().is_some();

        let forward_jump_threshold = (2.5 * self.clock.rate()).max(2.5);
        if had_pending_seek
            || layout_changed
            || effective_sec + 0.25 < self.last_media_sec
            || effective_sec - self.last_media_sec > forward_jump_threshold
        {
            self.seek_to_with_viewport(raw_media_sec, viewport_w, viewport_h);
        } else {
            self.last_layout = Some(sig);
            self.last_media_sec = effective_sec;
        }

        // Drop expired comments; only re-run keyword filter when keywords actually changed.
        self.active.retain(|c| {
            effective_sec >= c.spawn_time && effective_sec <= c.spawn_time + c.duration
        });
        self.sync_blocked_filter_if_changed();

        let metrics = self.layout_metrics(viewport_h);

        // Spawn newly due comments
        while self.cursor < self.items.len() {
            let item_time = self.items[self.cursor].time_sec;
            if item_time > effective_sec {
                break;
            }
            let item_idx = self.cursor;
            self.cursor += 1;

            if effective_sec - item_time > 1.5 {
                continue;
            }
            self.try_spawn_item(
                item_idx,
                effective_sec,
                viewport_w,
                metrics.total_lanes,
                Some(effective_sec),
            );
        }

        // Compute frame positions strictly within [TOP_PAD, area_bottom]
        let mut out = Vec::with_capacity(self.active.len());
        for c in &self.active {
            let item = &self.items[c.item_idx];
            let progress = ((effective_sec - c.spawn_time) / c.duration).clamp(0.0, 1.0) as f32;
            let scaled_font = item.font_size * self.config.font_scale;
            let (x, y) = match item.mode {
                DanmakuMode::Scroll => {
                    let x = viewport_w - progress * (viewport_w + c.width_px);
                    let y = TOP_PAD + (c.row as f32) * metrics.line_height;
                    (x, y)
                }
                DanmakuMode::Top => {
                    let x = ((viewport_w - c.width_px) * 0.5).max(8.0);
                    let y = TOP_PAD + (c.row as f32) * metrics.line_height;
                    (x, y)
                }
                DanmakuMode::Bottom => {
                    let x = ((viewport_w - c.width_px) * 0.5).max(8.0);
                    let lane = metrics.total_lanes.saturating_sub(1).saturating_sub(c.row);
                    let y = (metrics.area_bottom - ((lane + 1) as f32) * metrics.line_height)
                        .max(TOP_PAD);
                    (x, y)
                }
            };
            out.push(VisibleDanmaku {
                #[cfg(test)]
                id: item.id,
                text: Arc::clone(&item.text),
                color_rgb: item.color_rgb,
                font_size: scaled_font,
                x,
                y,
                opacity: self.config.opacity,
            });
        }
        out
    }

    fn find_scroll_row(
        &self,
        total_lanes: usize,
        viewport_w: f32,
        new_width: f32,
        now_sec: f64,
        new_duration: f64,
    ) -> Option<usize> {
        let gap = 36.0_f32;
        for row in 0..total_lanes {
            let mut occupied = false;
            for c in &self.active {
                if c.row != row || c.spawn_time + c.duration <= now_sec {
                    continue;
                }
                match self.items[c.item_idx].mode {
                    DanmakuMode::Top | DanmakuMode::Bottom => {
                        occupied = true;
                        break;
                    }
                    DanmakuMode::Scroll => {
                        let elapsed = (now_sec - c.spawn_time).max(0.0);
                        let prev_progress = (elapsed / c.duration) as f32;
                        let prev_right =
                            viewport_w - prev_progress * (viewport_w + c.width_px) + c.width_px;
                        if prev_right + gap > viewport_w {
                            occupied = true;
                            break;
                        }
                        // Guard against rear-end catch-up if durations diverge across comments.
                        let prev_remaining = (c.spawn_time + c.duration - now_sec).max(0.0);
                        let new_speed = (viewport_w + new_width) as f64 / new_duration.max(0.1);
                        if new_speed * prev_remaining > viewport_w as f64 {
                            occupied = true;
                            break;
                        }
                    }
                }
            }
            if !occupied {
                return Some(row);
            }
        }
        None
    }

    fn find_fixed_row(&self, mode: DanmakuMode, total_lanes: usize, now_sec: f64) -> Option<usize> {
        for lane in 0..total_lanes {
            let row = match mode {
                DanmakuMode::Bottom => total_lanes - 1 - lane,
                DanmakuMode::Top | DanmakuMode::Scroll => lane,
            };
            let taken = self
                .active
                .iter()
                .any(|c| c.row == row && c.spawn_time + c.duration > now_sec);
            if !taken {
                return Some(row);
            }
        }
        None
    }
}

fn text_matches_keywords(text: &str, keywords: &[String]) -> bool {
    if keywords.is_empty() {
        return false;
    }
    let lower = text.to_lowercase();
    keywords.iter().any(|kw| lower.contains(kw))
}

fn estimate_text_width(text: &str, font_size: f32) -> f32 {
    let mut units = 0.0_f32;
    for ch in text.chars() {
        units += if ch.is_ascii() { 0.6 } else { 1.05 };
    }
    (units * font_size).max(font_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn monotonic_clock_advances_with_rate_and_freezes_when_paused() {
        let mut clk = MonotonicClock::default();
        let t0 = Instant::now();
        clk.sync(10.0, false, 1.5, t0);
        assert!(!clk.is_paused());
        assert!((clk.now_sec(t0 + Duration::from_secs(2)) - 13.0).abs() < 1e-6);

        clk.sync(13.0, true, 1.5, t0 + Duration::from_secs(2));
        assert!(clk.is_paused());
        assert!((clk.now_sec(t0 + Duration::from_secs(10)) - 13.0).abs() < 1e-6);
    }

    #[test]
    fn equal_time_comments_keep_source_order_after_filtering() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            {"time": 2.0, "text": "later"},
            {"time": 1.0, "text": "first"},
            {"time": 1.0, "text": ""},
            {"time": 1.0, "text": "second"}
        ]));
        let ids: Vec<_> = engine.items.iter().map(|item| item.id).collect();
        assert_eq!(ids, [2, 4, 1]);
    }

    #[test]
    fn engine_applies_display_settings_and_clears_visible_comments() {
        let mut engine = DanmakuEngine::default();
        engine
            .config
            .apply_json(&json!({"opacity": 0.5, "fontScale": 1.5}));
        engine.load_json(&json!([
            {"time": 1.0, "text": "Test", "color": 0xff0000, "fontSize": 20}
        ]));
        assert!(engine.has_items());
        let now = Instant::now();
        engine.clock.sync(1.2, false, 1.0, now);
        let frame = engine.step(1280.0, 720.0, now);
        assert_eq!(frame.len(), 1);
        let comment = &frame[0];
        assert_eq!(comment.id, 1);
        assert_eq!(comment.color_rgb, 0xff0000);
        assert_eq!(comment.font_size, 30.0);
        assert_eq!(comment.opacity, 0.5);
        assert!((0.0..1280.0).contains(&comment.x));

        engine.clear();
        assert!(!engine.has_items());
        assert!(engine.step(1280.0, 720.0, now).is_empty());
    }

    #[test]
    fn engine_assigns_non_overlapping_lanes_filters_keywords_and_resets_on_seek() {
        let mut engine = DanmakuEngine::default();
        engine.config.blocked_keywords = vec!["spoiler".into()];
        let loaded = engine.load_json(&json!([
            { "time": 5.0, "mode": "scroll", "color": 16777215, "text": "First comment", "fontSize": 24 },
            { "time": 5.0, "mode": "scroll", "color": 16777215, "text": "Second comment", "fontSize": 24 },
            { "time": 5.0, "mode": "scroll", "color": 16777215, "text": "Huge SPOILER here", "fontSize": 24 },
            { "time": 5.1, "mode": "top", "color": 16711680, "text": "Pinned top", "fontSize": 24 }
        ]));
        assert_eq!(loaded, 4);

        let t0 = Instant::now();
        engine.clock.sync(5.2, false, 1.0, t0);
        let frame = engine.step(1280.0, 720.0, t0);
        // Spoiler filtered out -> 3 visible comments
        assert_eq!(frame.len(), 3);
        let scrolls: Vec<&VisibleDanmaku> = frame
            .iter()
            .filter(|d| d.text.contains("comment"))
            .collect();
        assert_eq!(scrolls.len(), 2);
        // Non-overlapping distinct lanes
        assert_ne!(scrolls[0].y, scrolls[1].y);

        // Seeking back clears active comments cleanly
        engine
            .clock
            .sync(1.0, false, 1.0, t0 + Duration::from_millis(50));
        let after_seek = engine.step(1280.0, 720.0, t0 + Duration::from_millis(50));
        assert!(after_seek.is_empty());
    }

    #[test]
    fn seek_to_replays_in_flight_scroll_top_and_bottom_comments() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Scroll msg", "fontSize": 24 },
            { "time": 1.0, "mode": "top", "color": 0xFF0000, "text": "Top msg", "fontSize": 24 },
            { "time": 1.0, "mode": "bottom", "color": 0x00FF00, "text": "Bottom msg", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(2.0, false, 1.0, t0);
        engine.seek_to(2.0);
        let frame = engine.step(1280.0, 720.0, t0);
        let texts: Vec<&str> = frame.iter().map(|d| d.text.as_ref()).collect();
        assert_eq!(frame.len(), 3);
        assert!(texts.contains(&"Scroll msg"));
        assert!(texts.contains(&"Top msg"));
        assert!(texts.contains(&"Bottom msg"));
    }

    #[test]
    fn late_resume_position_replaces_opening_comments_without_reloading() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 0.0, "text": "opening" },
            { "time": 900.0, "text": "resumed" }
        ]));
        let now = Instant::now();
        engine.clock.sync(0.0, false, 1.0, now);
        assert_eq!(&*engine.step(1280.0, 720.0, now)[0].text, "opening");

        let resumed = now + Duration::from_millis(200);
        engine.clock.sync(900.5, false, 1.0, resumed);
        let frame = engine.step(1280.0, 720.0, resumed);
        assert_eq!(frame.len(), 1);
        assert_eq!(&*frame[0].text, "resumed");
    }

    #[test]
    fn repeated_non_seek_clock_sync_preserves_active_comments() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Steady scroll", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(1.1, false, 1.0, t0);
        let first = engine.step(1280.0, 720.0, t0);
        assert_eq!(first.len(), 1);
        let first_x = first[0].x;

        // Simulate repeated non-seek syncClock calls (e.g. pause, resume, rate change)
        let t1 = t0 + Duration::from_millis(500);
        engine.clock.sync(1.6, true, 1.0, t1);
        let paused_frame = engine.step(1280.0, 720.0, t1);
        assert_eq!(paused_frame.len(), 1);
        assert!(paused_frame[0].x < first_x);

        let t2 = t1 + Duration::from_millis(500);
        engine.clock.sync(1.6, false, 1.5, t2);
        let resumed_frame = engine.step(1280.0, 720.0, t2 + Duration::from_millis(400));
        assert_eq!(resumed_frame.len(), 1);
        assert_eq!(&*resumed_frame[0].text, "Steady scroll");
        assert!(resumed_frame[0].x < paused_frame[0].x);
    }

    #[test]
    fn positive_offset_sec_delays_comments_without_reloading() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 5.0, "mode": "top", "color": 0xFFFFFF, "text": "Delayed comment", "fontSize": 24 }
        ]));
        engine.config.apply_json(&json!({ "offsetSec": 2.0 }));

        let t0 = Instant::now();
        engine.clock.sync(5.5, false, 1.0, t0);
        engine.seek_to(5.5);
        let early = engine.step(1280.0, 720.0, t0);
        assert!(early.is_empty());

        let t1 = t0 + Duration::from_millis(1700);
        let delayed = engine.step(1280.0, 720.0, t1);
        assert_eq!(delayed.len(), 1);
        assert_eq!(&*delayed[0].text, "Delayed comment");
    }

    #[test]
    fn strict_area_bounds_enforced_for_all_modes_at_1080p() {
        let mut engine = DanmakuEngine::default();
        engine.apply_config_json(&json!({ "areaRatio": 0.25, "fontScale": 1.0 }));
        engine.load_json(&json!([
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Scroll 1", "fontSize": 24 },
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Scroll 2", "fontSize": 24 },
            { "time": 1.0, "mode": "top", "color": 0xFF0000, "text": "Top 1", "fontSize": 24 },
            { "time": 1.0, "mode": "bottom", "color": 0x00FF00, "text": "Bottom 1", "fontSize": 24 },
            { "time": 1.0, "mode": "bottom", "color": 0x00FF00, "text": "Bottom 2", "fontSize": 24 },
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Overflow dropped", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(1.1, false, 1.0, t0);
        let frame = engine.step(1920.0, 1080.0, t0);
        let metrics = engine.layout_metrics(1080.0);
        assert!((metrics.area_bottom - 270.0).abs() < 1e-3);
        assert_eq!(frame.len(), metrics.total_lanes);
        assert!(engine.stats().dropped_no_lane >= 1);

        for item in &frame {
            assert!(
                item.y >= TOP_PAD,
                "{} y={} below TOP_PAD {}",
                item.text,
                item.y,
                TOP_PAD
            );
            assert!(
                item.y + metrics.line_height <= 270.0 + 1e-3,
                "{} bottom {} exceeds 270.0",
                item.text,
                item.y + metrics.line_height
            );
        }

        // Full-screen (area_ratio = 1.0) preserves 48px subtitle safe margin
        engine.apply_config_json(&json!({ "areaRatio": 1.0 }));
        let full_frame = engine.step(1920.0, 1080.0, t0);
        let full_metrics = engine.layout_metrics(1080.0);
        assert!((full_metrics.area_bottom - (1080.0 - 48.0)).abs() < 1e-3);
        for item in &full_frame {
            assert!(item.y >= TOP_PAD);
            assert!(item.y + full_metrics.line_height <= 1032.0 + 1e-3);
        }
    }

    #[test]
    fn mixed_mode_same_second_spawn_never_shares_row_or_overlaps_y() {
        let mut engine = DanmakuEngine::default();
        engine.apply_config_json(&json!({ "areaRatio": 0.25, "fontScale": 1.0 }));
        engine.load_json(&json!([
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "S1", "fontSize": 24 },
            { "time": 1.0, "mode": "top", "color": 0xFF0000, "text": "T1", "fontSize": 24 },
            { "time": 1.0, "mode": "bottom", "color": 0x00FF00, "text": "B1", "fontSize": 24 },
            { "time": 1.0, "mode": "scroll", "color": 0xFFFFFF, "text": "S2", "fontSize": 24 },
            { "time": 1.0, "mode": "top", "color": 0xFF0000, "text": "T2", "fontSize": 24 },
            { "time": 1.0, "mode": "bottom", "color": 0x00FF00, "text": "B2", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(1.05, false, 1.0, t0);
        let frame = engine.step(1920.0, 1080.0, t0);
        let metrics = engine.layout_metrics(1080.0);

        // Verify distinct shared rows in active state
        let mut rows: Vec<usize> = engine.active.iter().map(|c| c.row).collect();
        rows.sort_unstable();
        rows.dedup();
        assert_eq!(rows.len(), engine.active.len());

        // Verify no vertical overlap between any pair of visible comments
        for i in 0..frame.len() {
            for j in (i + 1)..frame.len() {
                let a = &frame[i];
                let b = &frame[j];
                let separated = a.y + metrics.line_height <= b.y + 1e-3
                    || b.y + metrics.line_height <= a.y + 1e-3;
                assert!(
                    separated,
                    "comments '{}' (y={}) and '{}' (y={}) overlap vertically (line_height={})",
                    a.text, a.y, b.text, b.y, metrics.line_height
                );
            }
        }
    }

    #[test]
    fn updating_blocked_keywords_while_paused_removes_active_comments_on_next_step() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 2.0, "mode": "scroll", "color": 0xFFFFFF, "text": "Safe comment", "fontSize": 24 },
            { "time": 2.0, "mode": "top", "color": 0xFF0000, "text": "Major SPOILER alert", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(2.2, true, 1.0, t0);
        engine.seek_to(2.2);
        let before = engine.step(1280.0, 720.0, t0);
        assert_eq!(before.len(), 2);

        // Update keywords while paused via config.apply_json and step()
        engine
            .config
            .apply_json(&json!({ "blockedKeywords": ["spoiler"] }));
        let after = engine.step(1280.0, 720.0, t0 + Duration::from_millis(100));
        assert_eq!(after.len(), 1);
        assert_eq!(&*after[0].text, "Safe comment");
        assert_eq!(engine.stats().dropped_blocked, 1);
    }

    #[test]
    fn updating_layout_config_while_paused_reflows_without_reload_and_opacity_does_not() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 2.0, "mode": "bottom", "color": 0x00FF00, "text": "Bottom note", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.clock.sync(2.5, true, 1.0, t0);
        engine.seek_to(2.5);
        let initial = engine.step(1920.0, 1080.0, t0);
        assert_eq!(initial.len(), 1);
        let initial_y = initial[0].y;
        let initial_seeks = engine.stats().seek_count;
        let initial_loads = engine.stats().load_count;

        // Opacity-only change must NOT trigger reflow
        engine.apply_config_json(&json!({ "opacity": 0.4 }));
        let after_opacity = engine.step(1920.0, 1080.0, t0 + Duration::from_millis(50));
        assert_eq!(after_opacity.len(), 1);
        assert!((after_opacity[0].opacity - 0.4).abs() < 1e-6);
        assert_eq!(engine.stats().seek_count, initial_seeks);
        assert_eq!(engine.stats().load_count, initial_loads);

        // areaRatio change while paused triggers reflow without load_json
        engine.apply_config_json(&json!({ "areaRatio": 0.25 }));
        let after_area = engine.step(1920.0, 1080.0, t0 + Duration::from_millis(100));
        assert_eq!(after_area.len(), 1);
        assert!(after_area[0].y < initial_y);
        assert!(after_area[0].y + engine.layout_metrics(1080.0).line_height <= 270.0 + 1e-3);
        assert_eq!(engine.stats().seek_count, initial_seeks + 1);
        assert_eq!(engine.stats().load_count, initial_loads);

        // fontScale change while paused triggers reflow without load_json
        engine.apply_config_json(&json!({ "fontScale": 1.5 }));
        let after_font = engine.step(1920.0, 1080.0, t0 + Duration::from_millis(150));
        assert_eq!(after_font.len(), 1);
        assert!((after_font[0].font_size - 36.0).abs() < 1e-3);
        assert_eq!(engine.stats().seek_count, initial_seeks + 2);
        assert_eq!(engine.stats().load_count, initial_loads);
    }

    #[test]
    fn next_wake_delay_ms_tracks_idle_gaps_rate_pause_and_end_of_stream() {
        let mut engine = DanmakuEngine::default();
        engine.load_json(&json!([
            { "time": 10.0, "mode": "top", "color": 0xFFFFFF, "text": "Only comment", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        // Paused -> None
        engine.clock.sync(2.0, true, 1.0, t0);
        assert_eq!(engine.next_wake_delay_ms(t0), None);

        // Playing at 1.0x with 8.0s until next comment -> 8000ms
        engine.clock.sync(2.0, false, 1.0, t0);
        assert_eq!(engine.next_wake_delay_ms(t0), Some(8000));

        // Playing at 2.0x with 8.0s media gap -> 4000ms wall-clock
        engine.clock.sync(2.0, false, 2.0, t0);
        assert_eq!(engine.next_wake_delay_ms(t0), Some(4000));

        // Active comment on screen -> Some(0)
        let t1 = t0 + Duration::from_secs(4); // media_sec = 2.0 + 4.0 * 2.0 = 10.0
        let active_frame = engine.step(1280.0, 720.0, t1);
        assert_eq!(active_frame.len(), 1);
        assert!(engine.has_active());
        assert_eq!(engine.next_wake_delay_ms(t1), Some(0));

        // After last comment expires -> None
        let t2 = t1 + Duration::from_secs(5); // media_sec = 20.0, past 10.0 + 4.5
        let empty_frame = engine.step(1280.0, 720.0, t2);
        assert!(empty_frame.is_empty());
        assert!(!engine.has_active());
        assert_eq!(engine.next_wake_delay_ms(t2), None);
    }

    #[test]
    fn positive_offset_does_not_freeze_zero_second_comments_or_wake_early() {
        let mut engine = DanmakuEngine::default();
        engine.apply_config_json(&json!({ "offsetSec": 5.0 }));
        engine.load_json(&json!([
            { "time": 0.0, "mode": "top", "color": 0xFFFFFF, "text": "Opening", "fontSize": 24 }
        ]));

        let t0 = Instant::now();
        engine.sync_clock(1.0, false, 1.0, true, t0);
        // media_sec=1.0 with offset=+5.0 => effective=-4.0; Opening must NOT appear yet.
        let early = engine.step(1280.0, 720.0, t0);
        assert!(early.is_empty());
        // Wake delay should accurately wait 4000ms until media_sec=5.0.
        assert_eq!(engine.next_wake_delay_ms(t0), Some(4000));

        // At media_sec=5.2 (effective=0.2), Opening appears cleanly.
        let on_time = engine.step(1280.0, 720.0, t0 + Duration::from_millis(4200));
        assert_eq!(on_time.len(), 1);
        assert_eq!(&*on_time[0].text, "Opening");
    }

    #[test]
    fn initial_seek_before_first_step_uses_real_viewport_not_1080p_default() {
        let mut engine = DanmakuEngine::default();
        engine.apply_config_json(&json!({ "areaRatio": 0.5, "fontScale": 1.0 }));
        let mut rows = Vec::new();
        for i in 0..12 {
            rows.push(json!({
                "time": 1.0,
                "mode": "bottom",
                "color": 0x00FF00,
                "text": format!("Bottom {i}"),
                "fontSize": 24
            }));
        }
        engine.load_json(&JsonValue::Array(rows));

        let t0 = Instant::now();
        // Seek arrives BEFORE any step() provides the real 1280x720 viewport.
        engine.sync_clock(1.5, false, 1.0, true, t0);
        let frame = engine.step(1280.0, 720.0, t0);
        let metrics = engine.layout_metrics(720.0);
        assert_eq!(frame.len(), metrics.total_lanes);

        // No comment may exceed 720p area_bottom or collapse onto a duplicate Y lane.
        let mut ys: Vec<i32> = Vec::new();
        for item in &frame {
            assert!(item.y >= TOP_PAD);
            assert!(item.y + metrics.line_height <= metrics.area_bottom + 1e-3);
            ys.push(item.y.round() as i32);
        }
        ys.sort_unstable();
        ys.dedup();
        assert_eq!(ys.len(), frame.len());
    }

    #[test]
    fn sync_clock_ignores_small_position_jitter_and_resyncs_on_drift_or_state_change() {
        let mut engine = DanmakuEngine::default();
        let t0 = Instant::now();
        assert!(engine.sync_clock(10.0, false, 1.0, true, t0));

        // 200ms later, mpv reports a slightly lagged position (10.16s vs clock 10.20s, drift 40ms).
        let t1 = t0 + Duration::from_millis(200);
        assert!(!engine.sync_clock(10.16, false, 1.0, false, t1));
        assert!((engine.clock.now_sec(t1) - 10.20).abs() < 1e-6);

        // Drift above 250ms triggers a re-anchor.
        let t2 = t0 + Duration::from_millis(400);
        assert!(engine.sync_clock(11.0, false, 1.0, false, t2));
        assert!((engine.clock.now_sec(t2) - 11.0).abs() < 1e-6);

        // Pause transition always triggers re-anchor even with zero drift.
        assert!(engine.sync_clock(11.0, true, 1.0, false, t2));
        assert!(engine.clock.is_paused());
    }
}
