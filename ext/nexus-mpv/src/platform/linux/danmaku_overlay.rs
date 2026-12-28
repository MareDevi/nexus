//! Transparent, pointer-transparent GTK 4 danmaku overlay (`nexus/danmaku-overlay`).
//!
//! Sits in the normal NSH widget order above `MpvSurface` (including Wayland PQ HDR
//! underlays via `hdr_plane.rs`) and below OSD controls. Driven by `add_tick_callback`
//! synced to the display VSync (60/120/144/240Hz) with an LRU rasterized surface cache.

#![cfg(target_os = "linux")]

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::time::Instant;

use gtk4::cairo::{self, Format, ImageSurface};
use gtk4::{self as gtk, glib, prelude::*};
use nsh_platform_linux::{ComponentContext, NativeComponent};
use serde_json::Value as JsonValue;

use crate::danmaku::{DanmakuEngine, VisibleDanmaku};

const MAX_CACHED_SURFACES: usize = 256;

struct CachedDanmakuSurface {
    surface: ImageSurface,
    font_size_key: u32,
}

#[derive(Default)]
struct SurfaceCache {
    map: HashMap<u64, CachedDanmakuSurface>,
    order: VecDeque<u64>,
}

impl SurfaceCache {
    fn get_or_render(&mut self, item: &VisibleDanmaku) -> Option<ImageSurface> {
        let size_key = (item.font_size * 10.0).round() as u32;
        if let Some(hit) = self.map.get(&item.id)
            && hit.font_size_key == size_key
        {
            return Some(hit.surface.clone());
        }

        let surface = rasterize_danmaku(item)?;
        if self.map.len() >= MAX_CACHED_SURFACES
            && let Some(evict) = self.order.pop_front()
        {
            self.map.remove(&evict);
        }
        self.order.push_back(item.id);
        self.map.insert(
            item.id,
            CachedDanmakuSurface {
                surface: surface.clone(),
                font_size_key: size_key,
            },
        );
        Some(surface)
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }
}

fn rasterize_danmaku(item: &VisibleDanmaku) -> Option<ImageSurface> {
    let probe = ImageSurface::create(Format::ARgb32, 1, 1).ok()?;
    let probe_cr = cairo::Context::new(&probe).ok()?;
    probe_cr.select_font_face("Sans", cairo::FontSlant::Normal, cairo::FontWeight::Bold);
    probe_cr.set_font_size(f64::from(item.font_size));
    let extents = probe_cr.text_extents(&item.text).ok()?;

    let pad = 6.0;
    let w = (extents.width() + pad * 2.0).ceil().clamp(8.0, 2048.0) as i32;
    let h = (f64::from(item.font_size) * 1.45 + pad * 2.0)
        .ceil()
        .clamp(16.0, 256.0) as i32;

    let surface = ImageSurface::create(Format::ARgb32, w, h).ok()?;
    let cr = cairo::Context::new(&surface).ok()?;
    cr.select_font_face("Sans", cairo::FontSlant::Normal, cairo::FontWeight::Bold);
    cr.set_font_size(f64::from(item.font_size));

    let x = pad - extents.x_bearing();
    let y = pad + f64::from(item.font_size) * 1.05;

    // Dark outline for legibility over bright HDR/SDR frames
    cr.move_to(x, y);
    cr.text_path(&item.text);
    cr.set_source_rgba(0.0, 0.0, 0.0, 0.85);
    cr.set_line_width(3.0);
    cr.set_line_join(cairo::LineJoin::Round);
    let _ = cr.stroke_preserve();

    let r = f64::from((item.color_rgb >> 16) & 0xFF) / 255.0;
    let g = f64::from((item.color_rgb >> 8) & 0xFF) / 255.0;
    let b = f64::from(item.color_rgb & 0xFF) / 255.0;
    cr.set_source_rgba(r, g, b, 1.0);
    let _ = cr.fill();

    Some(surface)
}

struct OverlayInner {
    engine: DanmakuEngine,
    cache: SurfaceCache,
}

pub struct DanmakuOverlaySurface {
    area: gtk::DrawingArea,
    inner: Rc<RefCell<OverlayInner>>,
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
        }));

        {
            let inner_ref = Rc::clone(&inner);
            area.set_draw_func(move |_area, cr, width, height| {
                let mut state = inner_ref.borrow_mut();
                let visible = state.engine.step(width as f32, height as f32, Instant::now());
                for item in &visible {
                    if let Some(surface) = state.cache.get_or_render(item) {
                        let _ = cr.set_source_surface(&surface, f64::from(item.x), f64::from(item.y));
                        let _ = cr.paint_with_alpha(f64::from(item.opacity));
                    }
                }
            });
        }

        {
            let inner_ref = Rc::clone(&inner);
            area.add_tick_callback(move |widget, _clock| {
                let should_redraw = {
                    let state = inner_ref.borrow();
                    state.engine.config.enabled
                        && state.engine.has_items()
                        && !state.engine.clock.is_paused()
                };
                if should_redraw {
                    widget.queue_draw();
                }
                glib::ControlFlow::Continue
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
            state.engine.config.apply_json(val);
            self.area.queue_draw();
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        let mut state = self.inner.borrow_mut();
        match name {
            "loadDanmaku" => {
                if let Some(items) = args.get("items") {
                    state.cache.clear();
                    state.engine.load_json(items);
                    self.area.queue_draw();
                }
            }
            "syncClock" => {
                let pos = args.get("position").and_then(JsonValue::as_f64).unwrap_or(0.0);
                let paused = args.get("paused").and_then(JsonValue::as_bool).unwrap_or(false);
                let rate = args.get("rate").and_then(JsonValue::as_f64).unwrap_or(1.0);
                let is_seek = args.get("seek").and_then(JsonValue::as_bool).unwrap_or(false);
                state.engine.clock.sync(pos, paused, rate, Instant::now());
                if is_seek {
                    state.engine.seek_to(pos);
                }
                self.area.queue_draw();
            }
            "setConfig" => {
                state.engine.config.apply_json(args);
                self.area.queue_draw();
            }
            "clear" => {
                state.cache.clear();
                state.engine.clear();
                self.area.queue_draw();
            }
            _ => {}
        }
    }
}
