//! Transparent, pointer-transparent GPU-composited GTK 4 danmaku overlay (`nexus/danmaku-overlay`).
//!
//! Sits in the normal NSH widget order above `MpvSurface` (including Wayland PQ HDR
//! underlays via `hdr_plane.rs`) and below OSD controls.
//!
//! Architecture:
//! - Subclasses `gtk::Widget` and implements `WidgetImpl::snapshot` so each visible
//!   comment is composited directly on the GPU via `snapshot.append_texture`, avoiding
//!   full-screen CPU Cairo rasterization and per-frame full-viewport texture uploads.
//! - Rasterizes each distinct `(text, color_rgb, font_size, display_scale)` once into a
//!   tightly-bounded `gdk::MemoryTexture` stored in a content-deduplicated LRU cache
//!   whose capacity exceeds `DanmakuConfig::max_on_screen` (eliminating cache thrashing
//!   and sharing one texture across repeated spam comments).
//! - Attaches `add_tick_callback` strictly on demand while comments are actively animating
//!   and detaches (`ControlFlow::Break`) when paused, disabled, or idle between comments,
//!   handing off to a single one-shot `glib::timeout_add_local_once` timer.

#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use gtk4::cairo::{self, Format, ImageSurface};
use gtk4::subclass::prelude::*;
use gtk4::{self as gtk, gdk, glib, graphene, gsk, pango, prelude::*};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::Value as JsonValue;

use crate::danmaku::{DanmakuEngine, VisibleDanmaku};

/// Strictly larger than `DanmakuConfig::max_on_screen` (300) to prevent LRU thrashing.
const MAX_CACHED_TEXTURES: usize = 384;
const MAX_CACHED_BYTES: usize = 48 * 1024 * 1024;
const TEXTURE_PAD_LOGICAL: f32 = 6.0;
const MAX_TEXTURE_W_PX: i32 = 4096;
const MAX_TEXTURE_H_PX: i32 = 512;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TextureKey {
    text: Arc<str>,
    color_rgb: u32,
    font_size_tenths: u32,
    scale_hundredths: u16,
}

impl TextureKey {
    fn from_item(item: &VisibleDanmaku, scale: f64) -> Self {
        Self {
            text: Arc::clone(&item.text),
            color_rgb: item.color_rgb,
            font_size_tenths: (item.font_size * 10.0).round().max(1.0) as u32,
            scale_hundredths: (scale.clamp(0.5, 4.0) * 100.0).round() as u16,
        }
    }
}

#[derive(Clone)]
struct CachedTexture {
    texture: gdk::MemoryTexture,
    logical_w: f32,
    logical_h: f32,
    byte_size: usize,
}

#[derive(Default)]
struct TextureCache {
    map: HashMap<TextureKey, CachedTexture>,
    order: VecDeque<TextureKey>,
    total_bytes: usize,
}

impl TextureCache {
    fn touch(&mut self, key: &TextureKey) {
        if let Some(pos) = self.order.iter().position(|k| k == key)
            && let Some(existing) = self.order.remove(pos)
        {
            self.order.push_back(existing);
        }
    }

    fn insert(&mut self, key: TextureKey, entry: CachedTexture) {
        if let Some(prev) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.byte_size);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }

        while (self.map.len() >= MAX_CACHED_TEXTURES
            || self.total_bytes.saturating_add(entry.byte_size) > MAX_CACHED_BYTES)
            && !self.order.is_empty()
        {
            if let Some(evict) = self.order.pop_front()
                && let Some(removed) = self.map.remove(&evict)
            {
                self.total_bytes = self.total_bytes.saturating_sub(removed.byte_size);
            }
        }

        self.order.push_back(key.clone());
        self.total_bytes = self.total_bytes.saturating_add(entry.byte_size);
        self.map.insert(key, entry);
    }

    fn get_or_render(
        &mut self,
        widget: &gtk::Widget,
        item: &VisibleDanmaku,
        scale: f64,
    ) -> Option<CachedTexture> {
        let key = TextureKey::from_item(item, scale);
        if let Some(hit) = self.map.get(&key).cloned() {
            self.touch(&key);
            return Some(hit);
        }

        let entry = rasterize_danmaku_texture(widget, item, scale)?;
        self.insert(key, entry.clone());
        Some(entry)
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

fn widget_display_scale(widget: &gtk::Widget) -> f64 {
    widget
        .native()
        .and_then(|n| n.surface())
        .map(|s| s.scale())
        .unwrap_or_else(|| f64::from(widget.scale_factor().max(1)))
        .clamp(1.0, 4.0)
}

fn rasterize_danmaku_texture(
    widget: &gtk::Widget,
    item: &VisibleDanmaku,
    scale: f64,
) -> Option<CachedTexture> {
    if item.text.contains('\0') {
        return None;
    }
    let layout = widget.create_pango_layout(Some(&item.text));
    let mut font = pango::FontDescription::new();
    font.set_family("Sans");
    font.set_weight(pango::Weight::Bold);
    font.set_absolute_size(f64::from(item.font_size) * f64::from(pango::SCALE));
    layout.set_font_description(Some(&font));
    layout.set_single_paragraph_mode(true);

    let (ink, _) = layout.pixel_extents();
    let pad = f64::from(TEXTURE_PAD_LOGICAL);
    let logical_w = (f64::from(ink.width()) + pad * 2.0).clamp(8.0, 2048.0);
    let logical_h = (f64::from(ink.height()) + pad * 2.0).clamp(16.0, 256.0);
    let phys_w = (logical_w * scale)
        .ceil()
        .clamp(8.0, f64::from(MAX_TEXTURE_W_PX)) as i32;
    let phys_h = (logical_h * scale)
        .ceil()
        .clamp(16.0, f64::from(MAX_TEXTURE_H_PX)) as i32;
    let actual_logical_w = (f64::from(phys_w) / scale) as f32;
    let actual_logical_h = (f64::from(phys_h) / scale) as f32;

    let surface = ImageSurface::create(Format::ARgb32, phys_w, phys_h).ok()?;
    let stride = surface.stride() as usize;
    {
        let cr = cairo::Context::new(&surface).ok()?;
        cr.scale(scale, scale);
        cr.translate(pad - f64::from(ink.x()), pad - f64::from(ink.y()));

        // Surround shaped glyphs with a crisp dark outline for readability over bright HDR/SDR frames.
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
    }
    surface.flush();
    let data = surface.take_data().ok()?;
    let byte_size = data.len();
    let bytes = glib::Bytes::from_owned(data);
    #[cfg(target_endian = "little")]
    let memory_format = gdk::MemoryFormat::B8g8r8a8Premultiplied;
    #[cfg(target_endian = "big")]
    let memory_format = gdk::MemoryFormat::A8r8g8b8Premultiplied;

    let texture = gdk::MemoryTexture::new(phys_w, phys_h, memory_format, &bytes, stride);
    Some(CachedTexture {
        texture,
        logical_w: actual_logical_w,
        logical_h: actual_logical_h,
        byte_size,
    })
}

struct OverlayInner {
    engine: DanmakuEngine,
    cache: TextureCache,
    wake_source: Option<glib::SourceId>,
    tick_id: Option<gtk::TickCallbackId>,
    last_frame_had_visible: bool,
}

impl OverlayInner {
    fn cancel_wake(&mut self) {
        if let Some(source) = self.wake_source.take() {
            source.remove();
        }
    }

    fn stop_tick(&mut self) {
        if let Some(tick) = self.tick_id.take() {
            tick.remove();
        }
    }

    fn stop_all_timers(&mut self) {
        self.cancel_wake();
        self.stop_tick();
    }

    fn should_tick(&self) -> bool {
        self.engine.config.enabled
            && self.engine.has_items()
            && !self.engine.clock.is_paused()
            && (self.engine.has_active() || self.last_frame_had_visible)
    }

    fn ensure_tick_running(&mut self, inner_rc: &Rc<RefCell<OverlayInner>>, widget: &gtk::Widget) {
        if self.tick_id.is_some() || !self.should_tick() {
            return;
        }
        self.cancel_wake();
        let inner_cb = Rc::clone(inner_rc);
        let tick = widget.add_tick_callback(move |w, _clock| {
            let mut state = inner_cb.borrow_mut();
            if state.should_tick() {
                w.queue_draw();
                return glib::ControlFlow::Continue;
            }
            // Detach from the GTK FrameClock immediately when idle/paused/disabled so
            // the application can sleep with zero background wakeups.
            state.tick_id = None;
            state.schedule_wake_if_needed(&inner_cb, w, Instant::now(), true);
            glib::ControlFlow::Break
        });
        self.tick_id = Some(tick);
    }

    fn schedule_wake_if_needed(
        &mut self,
        inner_rc: &Rc<RefCell<OverlayInner>>,
        widget: &gtk::Widget,
        now: Instant,
        allow_immediate_draw: bool,
    ) {
        if self.tick_id.is_some() || self.wake_source.is_some() {
            return;
        }
        let Some(delay_ms) = self.engine.next_wake_delay_ms(now) else {
            return;
        };
        if delay_ms == 0 && allow_immediate_draw {
            widget.queue_draw();
            return;
        }
        let effective_delay_ms = delay_ms.max(16);
        let inner_cb = Rc::clone(inner_rc);
        let widget_weak = widget.downgrade();
        let source =
            glib::timeout_add_local_once(Duration::from_millis(effective_delay_ms), move || {
                if let Ok(mut st) = inner_cb.try_borrow_mut() {
                    st.wake_source = None;
                }
                if let Some(w) = widget_weak.upgrade() {
                    w.queue_draw();
                }
            });
        self.wake_source = Some(source);
    }
}

mod widget_imp {
    use super::*;

    pub struct NexusDanmakuWidget {
        pub(super) inner: Rc<RefCell<OverlayInner>>,
    }

    impl Default for NexusDanmakuWidget {
        fn default() -> Self {
            Self {
                inner: Rc::new(RefCell::new(OverlayInner {
                    engine: DanmakuEngine::default(),
                    cache: TextureCache::default(),
                    wake_source: None,
                    tick_id: None,
                    last_frame_had_visible: false,
                })),
            }
        }
    }

    #[glib::object_subclass]
    impl ObjectSubclass for NexusDanmakuWidget {
        const NAME: &'static str = "NexusDanmakuWidget";
        type Type = super::NexusDanmakuWidget;
        type ParentType = gtk::Widget;
    }

    impl ObjectImpl for NexusDanmakuWidget {
        fn dispose(&self) {
            if let Ok(mut state) = self.inner.try_borrow_mut() {
                state.stop_all_timers();
                state.cache.clear();
            }
        }
    }

    impl WidgetImpl for NexusDanmakuWidget {
        fn snapshot(&self, snapshot: &gtk::Snapshot) {
            let obj = self.obj();
            let width = obj.width();
            let height = obj.height();
            if width <= 1 || height <= 1 {
                return;
            }

            let widget_ref: &gtk::Widget = obj.upcast_ref();
            let scale = widget_display_scale(widget_ref);
            let now = Instant::now();

            let mut state = self.inner.borrow_mut();
            let visible = state.engine.step(width as f32, height as f32, now);
            state.last_frame_had_visible = !visible.is_empty();

            if visible.is_empty() {
                state.stop_tick();
                state.schedule_wake_if_needed(&self.inner, widget_ref, now, false);
                return;
            }

            state.cancel_wake();
            if state.should_tick() {
                state.ensure_tick_running(&self.inner, widget_ref);
            } else {
                state.stop_tick();
            }

            let opacity = f64::from(visible[0].opacity);
            snapshot.push_opacity(opacity);
            for item in &visible {
                if let Some(entry) = state.cache.get_or_render(widget_ref, item, scale) {
                    let bounds = graphene::Rect::new(
                        item.x - TEXTURE_PAD_LOGICAL,
                        item.y - TEXTURE_PAD_LOGICAL,
                        entry.logical_w,
                        entry.logical_h,
                    );
                    snapshot.append_texture(&entry.texture, &bounds);
                }
            }
            snapshot.pop();
        }
    }
}

glib::wrapper! {
    pub struct NexusDanmakuWidget(ObjectSubclass<widget_imp::NexusDanmakuWidget>)
        @extends gtk::Widget,
        @implements gtk::Accessible, gtk::Buildable, gtk::ConstraintTarget;
}

impl NexusDanmakuWidget {
    fn new() -> Self {
        let widget: Self = glib::Object::new();
        widget.set_hexpand(true);
        widget.set_vexpand(true);
        widget.set_can_target(false);
        widget.set_focusable(false);
        widget
    }

    fn inner(&self) -> &Rc<RefCell<OverlayInner>> {
        &self.imp().inner
    }
}

pub struct DanmakuOverlaySurface {
    widget: NexusDanmakuWidget,
}

impl Drop for DanmakuOverlaySurface {
    fn drop(&mut self) {
        if let Ok(mut state) = self.widget.inner().try_borrow_mut() {
            state.stop_all_timers();
        }
    }
}

impl DanmakuOverlaySurface {
    pub fn new(_ctx: ComponentContext) -> Self {
        Self {
            widget: NexusDanmakuWidget::new(),
        }
    }

    fn schedule_redraw(&self, state: &mut OverlayInner, force_draw: bool) {
        let widget_ref: &gtk::Widget = self.widget.upcast_ref();
        state.cancel_wake();
        if state.should_tick() {
            state.ensure_tick_running(self.widget.inner(), widget_ref);
        } else {
            state.stop_tick();
            state.schedule_wake_if_needed(self.widget.inner(), widget_ref, Instant::now(), false);
        }
        if force_draw {
            widget_ref.queue_draw();
        }
    }
}

impl NativeComponent for DanmakuOverlaySurface {
    fn widget(&self) -> gtk::Widget {
        self.widget.clone().upcast()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        if name == "config"
            && let Some(val) = value
        {
            let mut state = self.widget.inner().borrow_mut();
            state.engine.apply_config_json(val);
            self.schedule_redraw(&mut state, true);
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        let mut state = self.widget.inner().borrow_mut();
        match name {
            "loadDanmaku" => {
                if let Some(items) = args.get("items") {
                    state.cache.clear();
                    state.engine.load_json(items);
                    self.schedule_redraw(&mut state, true);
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
                let changed = state
                    .engine
                    .sync_clock(pos, paused, rate, is_seek, Instant::now());
                if changed {
                    let needs_draw =
                        is_seek || state.engine.has_active() || state.last_frame_had_visible;
                    self.schedule_redraw(&mut state, needs_draw);
                }
            }
            "setConfig" => {
                state.engine.apply_config_json(args);
                self.schedule_redraw(&mut state, true);
            }
            "clear" => {
                state.stop_all_timers();
                state.cache.clear();
                state.engine.clear();
                state.last_frame_had_visible = false;
                self.widget.queue_draw();
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_entry(w: i32, h: i32) -> CachedTexture {
        let stride = (w as usize) * 4;
        let byte_size = stride * (h as usize);
        let bytes = glib::Bytes::from_owned(vec![0u8; byte_size]);
        let texture = gdk::MemoryTexture::new(
            w,
            h,
            gdk::MemoryFormat::B8g8r8a8Premultiplied,
            &bytes,
            stride,
        );
        CachedTexture {
            texture,
            logical_w: w as f32,
            logical_h: h as f32,
            byte_size,
        }
    }

    fn key(text: &str, color_rgb: u32, font_size_tenths: u32) -> TextureKey {
        TextureKey {
            text: Arc::from(text),
            color_rgb,
            font_size_tenths,
            scale_hundredths: 100,
        }
    }

    #[test]
    fn texture_cache_deduplicates_identical_comments_and_uses_true_lru_eviction() {
        let mut cache = TextureCache::default();
        // Capacity strictly exceeds max_on_screen (300) to avoid thrashing.
        const { assert!(MAX_CACHED_TEXTURES > 300) };

        for id in 1..=(MAX_CACHED_TEXTURES as u64) {
            cache.insert(key(&format!("msg-{id}"), 0xffffff, 240), make_entry(32, 32));
        }
        assert_eq!(cache.map.len(), MAX_CACHED_TEXTURES);

        // Touch msg-1 so msg-2 becomes the least-recently-used entry.
        let k1 = key("msg-1", 0xffffff, 240);
        let k2 = key("msg-2", 0xffffff, 240);
        cache.touch(&k1);
        cache.insert(key("msg-new", 0xffffff, 240), make_entry(32, 32));

        assert!(
            cache.map.contains_key(&k1),
            "recently touched entry must stay"
        );
        assert!(
            !cache.map.contains_key(&k2),
            "least-recently-used entry must evict"
        );

        // Re-inserting an identical content key deduplicates rather than growing count/bytes.
        let bytes_before = cache.total_bytes;
        cache.insert(k1.clone(), make_entry(32, 32));
        assert_eq!(cache.map.len(), MAX_CACHED_TEXTURES);
        assert_eq!(cache.total_bytes, bytes_before);
    }

    #[test]
    fn texture_cache_enforces_byte_budget_cap() {
        let mut cache = TextureCache::default();
        // Each 2048x256 BGRA texture is 2 MiB; 24 fit in 48 MiB.
        let single_bytes = 2048 * 256 * 4;
        assert_eq!(single_bytes, 2 * 1024 * 1024);

        for id in 1..=30 {
            cache.insert(
                key(&format!("wide-{id}"), 0xffffff, 240),
                make_entry(2048, 256),
            );
            assert!(
                cache.total_bytes <= MAX_CACHED_BYTES,
                "cache bytes {} exceeded cap {}",
                cache.total_bytes,
                MAX_CACHED_BYTES
            );
        }
        assert_eq!(cache.map.len(), MAX_CACHED_BYTES / single_bytes);
        assert!(!cache.map.contains_key(&key("wide-1", 0xffffff, 240)));
        assert!(cache.map.contains_key(&key("wide-30", 0xffffff, 240)));
    }
}
