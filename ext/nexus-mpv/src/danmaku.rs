//! Cross-platform monotonic-clock danmaku layout & lane collision engine.
//!
//! Never polls JS every frame: Rust holds a monotonic clock anchor synced only on
//! discrete playback transitions (seek, pause/resume, rate change, or drift correction),
//! enabling smooth 120Hz / 144Hz / 240Hz rendering on both Linux and Windows.

use std::time::Instant;

use serde_json::Value as JsonValue;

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
    pub id: u64,
    pub time_sec: f64,
    pub mode: DanmakuMode,
    pub color_rgb: u32,
    pub text: String,
    pub font_size: f32,
}

#[derive(Debug, Clone)]
pub(crate) struct DanmakuConfig {
    pub enabled: bool,
    pub opacity: f32,
    pub font_scale: f32,
    pub speed_px_per_sec: f32,
    pub area_ratio: f32,
    pub max_on_screen: usize,
    pub blocked_keywords: Vec<String>,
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
            blocked_keywords: Vec::new(),
        }
    }
}

impl DanmakuConfig {
    pub(crate) fn apply_json(&mut self, value: &JsonValue) {
        if let Some(v) = value.get("enabled").and_then(JsonValue::as_bool) {
            self.enabled = v;
        }
        if let Some(v) = value.get("opacity").and_then(JsonValue::as_f64) {
            self.opacity = (v as f32).clamp(0.1, 1.0);
        }
        if let Some(v) = value.get("fontScale").and_then(JsonValue::as_f64) {
            self.font_scale = (v as f32).clamp(0.5, 2.5);
        }
        if let Some(v) = value.get("speedPxPerSec").and_then(JsonValue::as_f64) {
            self.speed_px_per_sec = (v as f32).clamp(80.0, 600.0);
        }
        if let Some(v) = value.get("areaRatio").and_then(JsonValue::as_f64) {
            self.area_ratio = (v as f32).clamp(0.15, 1.0);
        }
        if let Some(v) = value.get("maxOnScreen").and_then(JsonValue::as_u64) {
            self.max_on_screen = (v as usize).clamp(10, 300);
        }
        if let Some(arr) = value.get("blockedKeywords").and_then(JsonValue::as_array) {
            self.blocked_keywords = arr
                .iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
                .filter(|s| !s.is_empty())
                .collect();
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
        let elapsed = now.saturating_duration_since(self.anchor_instant).as_secs_f64();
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

    pub(crate) fn is_paused(&self) -> bool {
        self.paused
    }
}

#[derive(Debug, Clone)]
struct ActiveComment {
    item_idx: usize,
    lane: usize,
    spawn_time: f64,
    duration: f64,
    width_px: f32,
}

#[derive(Debug, Clone)]
pub(crate) struct VisibleDanmaku {
    pub id: u64,
    pub text: String,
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
        }
    }
}

impl DanmakuEngine {
    pub(crate) fn load_json(&mut self, value: &JsonValue) -> usize {
        self.active.clear();
        self.cursor = 0;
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
                text: trimmed.to_owned(),
                font_size,
            });
        }
        parsed.sort_by(|a, b| a.time_sec.total_cmp(&b.time_sec));
        let count = parsed.len();
        self.items = parsed;
        self.seek_to(self.last_media_sec);
        count
    }

    pub(crate) fn clear(&mut self) {
        self.items.clear();
        self.active.clear();
        self.cursor = 0;
    }

    pub(crate) fn seek_to(&mut self, media_sec: f64) {
        self.active.clear();
        self.last_media_sec = media_sec.max(0.0);
        let lookback = (self.last_media_sec - 0.5).max(0.0);
        self.cursor = self
            .items
            .partition_point(|item| item.time_sec < lookback);
    }

    pub(crate) fn has_items(&self) -> bool {
        !self.items.is_empty()
    }

    fn is_blocked(&self, text: &str) -> bool {
        if self.config.blocked_keywords.is_empty() {
            return false;
        }
        let lower = text.to_ascii_lowercase();
        self.config
            .blocked_keywords
            .iter()
            .any(|kw| lower.contains(kw))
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

        let media_sec = self.clock.now_sec(now);
        // Detect backward seek or big forward jump (> 2.5s)
        if media_sec + 0.25 < self.last_media_sec || media_sec - self.last_media_sec > 2.5 {
            self.seek_to(media_sec);
        }
        self.last_media_sec = media_sec;

        // Drop expired comments
        self.active
            .retain(|c| media_sec >= c.spawn_time && media_sec <= c.spawn_time + c.duration);

        let line_height = (28.0 * self.config.font_scale).max(18.0);
        let max_lanes = ((viewport_h * self.config.area_ratio) / line_height).floor().max(1.0) as usize;
        let fixed_lanes = ((viewport_h * 0.4) / line_height).floor().max(1.0) as usize;

        // Spawn newly due comments
        while self.cursor < self.items.len() {
            let item_time = self.items[self.cursor].time_sec;
            if item_time > media_sec {
                break;
            }
            let item_idx = self.cursor;
            self.cursor += 1;

            if media_sec - item_time > 1.5 {
                continue;
            }
            if self.active.len() >= self.config.max_on_screen {
                continue;
            }
            if self.is_blocked(&self.items[item_idx].text) {
                continue;
            }

            let item = &self.items[item_idx];
            let scaled_font = item.font_size * self.config.font_scale;
            let est_width = estimate_text_width(&item.text, scaled_font);

            match item.mode {
                DanmakuMode::Scroll => {
                    let speed = self.config.speed_px_per_sec.max(80.0);
                    let duration = ((viewport_w + est_width) / speed) as f64;
                    if let Some(lane) = self.find_scroll_lane(
                        max_lanes,
                        viewport_w,
                        est_width,
                        media_sec,
                        duration,
                    ) {
                        self.active.push(ActiveComment {
                            item_idx,
                            lane,
                            spawn_time: item_time,
                            duration,
                            width_px: est_width,
                        });
                    }
                }
                DanmakuMode::Top | DanmakuMode::Bottom => {
                    let duration = 4.5_f64;
                    if let Some(lane) = self.find_fixed_lane(item.mode, fixed_lanes) {
                        self.active.push(ActiveComment {
                            item_idx,
                            lane,
                            spawn_time: item_time,
                            duration,
                            width_px: est_width,
                        });
                    }
                }
            }
        }

        // Compute frame positions
        let mut out = Vec::with_capacity(self.active.len());
        for c in &self.active {
            let item = &self.items[c.item_idx];
            let progress = ((media_sec - c.spawn_time) / c.duration).clamp(0.0, 1.0) as f32;
            let scaled_font = item.font_size * self.config.font_scale;
            let (x, y) = match item.mode {
                DanmakuMode::Scroll => {
                    let x = viewport_w - progress * (viewport_w + c.width_px);
                    let y = 12.0 + (c.lane as f32) * line_height;
                    (x, y)
                }
                DanmakuMode::Top => {
                    let x = ((viewport_w - c.width_px) * 0.5).max(8.0);
                    let y = 12.0 + (c.lane as f32) * line_height;
                    (x, y)
                }
                DanmakuMode::Bottom => {
                    let x = ((viewport_w - c.width_px) * 0.5).max(8.0);
                    let y = (viewport_h - 48.0 - ((c.lane + 1) as f32) * line_height).max(12.0);
                    (x, y)
                }
            };
            out.push(VisibleDanmaku {
                id: item.id,
                text: item.text.clone(),
                color_rgb: item.color_rgb,
                font_size: scaled_font,
                x,
                y,
                opacity: self.config.opacity,
            });
        }
        out
    }

    fn find_scroll_lane(
        &self,
        max_lanes: usize,
        viewport_w: f32,
        new_width: f32,
        now_sec: f64,
        new_duration: f64,
    ) -> Option<usize> {
        let gap = 36.0_f32;
        for lane in 0..max_lanes {
            let mut occupied = false;
            for c in &self.active {
                if self.items[c.item_idx].mode != DanmakuMode::Scroll || c.lane != lane {
                    continue;
                }
                let elapsed = (now_sec - c.spawn_time).max(0.0);
                let prev_progress = (elapsed / c.duration) as f32;
                let prev_right = viewport_w - prev_progress * (viewport_w + c.width_px) + c.width_px;
                if prev_right + gap > viewport_w {
                    occupied = true;
                    break;
                }
                // Prevent rear-end catch-up before previous comment leaves left edge
                let prev_remaining = (c.spawn_time + c.duration - now_sec).max(0.0);
                let new_speed = (viewport_w + new_width) as f64 / new_duration.max(0.1);
                let new_travel = new_speed * prev_remaining;
                if new_travel > viewport_w as f64 {
                    occupied = true;
                    break;
                }
            }
            if !occupied {
                return Some(lane);
            }
        }
        None
    }

    fn find_fixed_lane(&self, mode: DanmakuMode, max_lanes: usize) -> Option<usize> {
        for lane in 0..max_lanes {
            let taken = self
                .active
                .iter()
                .any(|c| self.items[c.item_idx].mode == mode && c.lane == lane);
            if !taken {
                return Some(lane);
            }
        }
        None
    }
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
    fn engine_applies_display_settings_and_clears_visible_comments() {
        let mut engine = DanmakuEngine::default();
        engine.config.apply_json(&json!({"opacity": 0.5, "fontScale": 1.5}));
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
        let scrolls: Vec<&VisibleDanmaku> = frame.iter().filter(|d| d.text.contains("comment")).collect();
        assert_eq!(scrolls.len(), 2);
        // Non-overlapping distinct lanes
        assert_ne!(scrolls[0].y, scrolls[1].y);

        // Seeking back clears active comments cleanly
        engine.clock.sync(1.0, false, 1.0, t0 + Duration::from_millis(50));
        let after_seek = engine.step(1280.0, 720.0, t0 + Duration::from_millis(50));
        assert!(after_seek.is_empty());
    }
}
