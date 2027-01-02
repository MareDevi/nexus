//! Transparent, pointer-transparent GTK 4 danmaku overlay (`nexus/danmaku-overlay`).
//!
//! Sits in the normal NSH widget order above `MpvSurface` (including Wayland PQ HDR
//! underlays via `hdr_plane.rs`) and below OSD controls. Driven by `add_tick_callback`
//! synced to the display VSync (60/120/144/240Hz) with an LRU rasterized surface cache.

#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gtk4::cairo::{self, Format, ImageSurface};
use gtk4::{self as gtk, gdk, glib, gsk, pango, prelude::*};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::Value as JsonValue;

use crate::danmaku::{DanmakuEngine, VisibleDanmaku};

const MAX_CACHED_SURFACES: usize = 256;
const MAX_CACHED_BYTES: usize = 32 * 1024 * 1024;

struct CachedDanmakuSurface {
    surface: ImageSurface,
    font_size_key: u32,
    byte_size: usize,
}

#[derive(Default)]
struct SurfaceCache {
    map: HashMap<u64, CachedDanmakuSurface>,
    order: VecDeque<u64>,
    total_bytes: usize,
}

impl SurfaceCache {
    fn touch(&mut self, id: u64) {
        if let Some(pos) = self.order.iter().position(|&k| k == id) {
            self.order.remove(pos);
        }
        self.order.push_back(id);
    }

    fn insert_surface(&mut self, id: u64, size_key: u32, surface: ImageSurface) {
        let byte_size = (surface.width().max(0) as usize)
            .saturating_mul(surface.height().max(0) as usize)
            .saturating_mul(4);

        if let Some(prev) = self.map.remove(&id) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.byte_size);
            if let Some(pos) = self.order.iter().position(|&k| k == id) {
                self.order.remove(pos);
            }
        }

        while (self.map.len() >= MAX_CACHED_SURFACES
            || self.total_bytes.saturating_add(byte_size) > MAX_CACHED_BYTES)
            && !self.order.is_empty()
        {
            if let Some(evict) = self.order.pop_front()
                && let Some(removed) = self.map.remove(&evict)
            {
                self.total_bytes = self.total_bytes.saturating_sub(removed.byte_size);
            }
        }

        self.order.push_back(id);
        self.total_bytes = self.total_bytes.saturating_add(byte_size);
        self.map.insert(
            id,
            CachedDanmakuSurface {
                surface,
                font_size_key: size_key,
                byte_size,
            },
        );
    }

    fn get_or_render(
        &mut self,
        area: &gtk::DrawingArea,
        item: &VisibleDanmaku,
    ) -> Option<ImageSurface> {
        let size_key = (item.font_size * 10.0).round() as u32;
        if let Some(hit) = self.map.get(&item.id)
            && hit.font_size_key == size_key
        {
            let surface = hit.surface.clone();
            self.touch(item.id);
            return Some(surface);
        }

        let surface = rasterize_danmaku(area, item)?;
        self.insert_surface(item.id, size_key, surface.clone());
        Some(surface)
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

fn rasterize_danmaku(area: &gtk::DrawingArea, item: &VisibleDanmaku) -> Option<ImageSurface> {
    // Shape the entire comment with GTK's font fallback. Cairo's single-face
    // text_path renders .notdef for CJK when the default face is Latin-only.
    if item.text.contains('\0') {
        return None;
    }
    let layout = area.create_pango_layout(Some(&item.text));
    let mut font = pango::FontDescription::new();
    font.set_family("Sans");
    font.set_weight(pango::Weight::Bold);
    font.set_absolute_size(f64::from(item.font_size) * f64::from(pango::SCALE));
    layout.set_font_description(Some(&font));
    layout.set_single_paragraph_mode(true);

    const PAD: i32 = 6;
    let (ink, _) = layout.pixel_extents();
    let w = (ink.width() + PAD * 2).clamp(8, 2048);
    let h = (ink.height() + PAD * 2).clamp(16, 256);
    let surface = ImageSurface::create(Format::ARgb32, w, h).ok()?;
    let cr = cairo::Context::new(&surface).ok()?;
    cr.translate(f64::from(PAD - ink.x()), f64::from(PAD - ink.y()));

    // Surround the shaped glyphs with a crisp dark outline on bright frames.
    let snapshot = gtk::Snapshot::new();
    let outline = gdk::RGBA::new(0.0, 0.0, 0.0, 0.85);
    let shadows = [
        (-1.0, -1.0),
        (0.0, -1.5),
        (1.0, -1.0),
        (-1.5, 0.0),
        (1.5, 0.0),
        (-1.0, 1.0),
        (0.0, 1.5),
        (1.0, 1.0),
    ]
    .map(|(x, y)| gsk::Shadow::new(outline, x, y, 0.0));
    snapshot.push_shadow(&shadows);
    let channel = |shift: u32| ((item.color_rgb >> shift) & 0xff) as f32 / 255.0;
    snapshot.append_layout(
        &layout,
        &gdk::RGBA::new(channel(16), channel(8), channel(0), 1.0),
    );
    snapshot.pop();
    snapshot.to_node()?.draw(&cr);
    cr.status().ok()?;
    Some(surface)
}

struct OverlayInner {
    engine: DanmakuEngine,
    cache: SurfaceCache,
    wake_source: Option<glib::SourceId>,
    last_frame_had_visible: bool,
}

impl OverlayInner {
    fn cancel_wake(&mut self) {
        if let Some(source) = self.wake_source.take() {
            source.remove();
        }
    }

    fn schedule_wake_if_needed(
        &mut self,
        inner_rc: &Rc<RefCell<OverlayInner>>,
        area: &gtk::DrawingArea,
        now: Instant,
        allow_immediate_draw: bool,
    ) {
        if self.wake_source.is_some() {
            return;
        }
        let Some(delay_ms) = self.engine.next_wake_delay_ms(now) else {
            return;
        };
        if delay_ms == 0 && allow_immediate_draw {
            area.queue_draw();
            return;
        }
        let effective_delay_ms = delay_ms.max(16);
        let inner_cb = Rc::clone(inner_rc);
        let area_weak = area.downgrade();
        let source =
            glib::timeout_add_local_once(Duration::from_millis(effective_delay_ms), move || {
                if let Ok(mut st) = inner_cb.try_borrow_mut() {
                    st.wake_source = None;
                }
                if let Some(area) = area_weak.upgrade() {
                    area.queue_draw();
                }
            });
        self.wake_source = Some(source);
    }
}

pub struct DanmakuOverlaySurface {
    area: gtk::DrawingArea,
    inner: Rc<RefCell<OverlayInner>>,
}

impl Drop for DanmakuOverlaySurface {
    fn drop(&mut self) {
        if let Ok(mut state) = self.inner.try_borrow_mut() {
            state.cancel_wake();
        }
    }
}

impl DanmakuOverlaySurface {
    pub fn new(_ctx: ComponentContext) -> Self {
        let area = gtk::DrawingArea::new();
        area.set_hexpand(true);
        area.set_vexpand(true);
        area.set_can_target(false);
        area.set_focusable(false);

        let inner = Rc::new(RefCell::new(OverlayInner {
            engine: DanmakuEngine::default(),
            cache: SurfaceCache::default(),
            wake_source: None,
            last_frame_had_visible: false,
        }));

        {
            let inner_ref = Rc::clone(&inner);
            area.set_draw_func(move |area, cr, width, height| {
                let now = Instant::now();
                let mut state = inner_ref.borrow_mut();
                let visible = state.engine.step(width as f32, height as f32, now);
                state.last_frame_had_visible = !visible.is_empty();
                if visible.is_empty() {
                    state.schedule_wake_if_needed(&inner_ref, area, now, false);
                } else {
                    state.cancel_wake();
                    for item in &visible {
                        if let Some(surface) = state.cache.get_or_render(area, item) {
                            let _ = cr.set_source_surface(
                                &surface,
                                f64::from(item.x),
                                f64::from(item.y),
                            );
                            let _ = cr.paint_with_alpha(f64::from(item.opacity));
                        }
                    }
                }
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            area.add_tick_callback(move |widget, _clock| {
                let mut state = inner_ref.borrow_mut();
                if !state.engine.config.enabled
                    || !state.engine.has_items()
                    || state.engine.clock.is_paused()
                {
                    return glib::ControlFlow::Continue;
                }
                if state.engine.has_active() || state.last_frame_had_visible {
                    widget.queue_draw();
                } else if let Some(area) = widget.downcast_ref::<gtk::DrawingArea>() {
                    state.schedule_wake_if_needed(&inner_ref, area, Instant::now(), true);
                }
                glib::ControlFlow::Continue
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            area.connect_destroy(move |_| {
                if let Ok(mut state) = inner_ref.try_borrow_mut() {
                    state.cancel_wake();
                }
            });
        }

        Self { area, inner }
    }
}

impl NativeComponent for DanmakuOverlaySurface {
    fn widget(&self) -> gtk::Widget {
        self.area.clone().upcast()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name == "config"
            && let Some(val) = value
        {
            let mut state = self.inner.borrow_mut();
            state.cancel_wake();
            state.engine.apply_config_json(val);
            self.area.queue_draw();
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        let mut state = self.inner.borrow_mut();
        match name {
            "loadDanmaku" => {
                if let Some(items) = args.get("items") {
                    state.cancel_wake();
                    state.cache.clear();
                    state.engine.load_json(items);
                    self.area.queue_draw();
                }
            }
            "syncClock" => {
                let pos = args
                    .get("position")
                    .and_then(JsonValue::as_f64)
                    .unwrap_or(0.0);
                let paused = args
                    .get("paused")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false);
                let rate = args.get("rate").and_then(JsonValue::as_f64).unwrap_or(1.0);
                let is_seek = args
                    .get("seek")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false);
                state.cancel_wake();
                state.engine.clock.sync(pos, paused, rate, Instant::now());
                if is_seek {
                    state.engine.seek_to(pos);
                }
                self.area.queue_draw();
            }
            "setConfig" => {
                state.cancel_wake();
                state.engine.apply_config_json(args);
                self.area.queue_draw();
            }
            "clear" => {
                state.cancel_wake();
                state.cache.clear();
                state.engine.clear();
                self.area.queue_draw();
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_surface(w: i32, h: i32) -> ImageSurface {
        ImageSurface::create(Format::ARgb32, w, h).expect("create test ImageSurface")
    }

    #[test]
    fn surface_cache_uses_true_lru_eviction_order() {
        let mut cache = SurfaceCache::default();
        for id in 1..=(MAX_CACHED_SURFACES as u64) {
            cache.insert_surface(id, 240, make_surface(32, 32));
        }
        assert_eq!(cache.map.len(), MAX_CACHED_SURFACES);

        // Touch id=1 so id=2 becomes the least-recently-used entry
        cache.touch(1);
        cache.insert_surface(MAX_CACHED_SURFACES as u64 + 1, 240, make_surface(32, 32));

        assert!(
            cache.map.contains_key(&1),
            "recently touched entry must stay"
        );
        assert!(
            !cache.map.contains_key(&2),
            "least-recently-used entry must evict"
        );
        assert!(cache.map.contains_key(&(MAX_CACHED_SURFACES as u64 + 1)));
    }

    #[test]
    fn surface_cache_enforces_byte_budget_cap() {
        let mut cache = SurfaceCache::default();
        // Each 2048x256 ARGB32 surface is 2 MiB (2_097_152 bytes); 16 fit in 32 MiB
        let single_bytes = 2048 * 256 * 4;
        assert_eq!(single_bytes, 2 * 1024 * 1024);

        for id in 1..=20 {
            cache.insert_surface(id, 240, make_surface(2048, 256));
            assert!(
                cache.total_bytes <= MAX_CACHED_BYTES,
                "cache bytes {} exceeded cap {}",
                cache.total_bytes,
                MAX_CACHED_BYTES
            );
        }
        assert_eq!(cache.map.len(), MAX_CACHED_BYTES / single_bytes);
        assert!(!cache.map.contains_key(&1));
        assert!(cache.map.contains_key(&20));
    }
}
