//! Transparent DirectComposition + Direct2D/DirectWrite danmaku overlay (`nexus/danmaku-overlay`).
//!
//! Renders scrolling and pinned comments onto a premultiplied-alpha DXGI composition
//! swap chain so NSH composites the overlay cleanly above the video surface (including
//! HDR10 / Dolby Vision swap chains) and below OSD controls.
//!
//! Architecture:
//! - Tracks logical DPI (`scaleFactor` prop) so layout, font sizes, stroke thickness,
//!   safe margins, and scroll velocity match Linux GTK4 across 100%–300% HiDPI displays
//!   while rasterizing at full native physical swap-chain resolution.
//! - Pre-renders each distinct `(text, color_rgb, font_size, dpi)` once into a tightly-sized
//!   offscreen `ID2D1Bitmap1` GPU texture stored in an LRU cache (capacity 384 / 48 MiB),
//!   replacing per-frame 6x `DrawText` shaping with a single `DrawBitmap` per visible item.
//! - Recovers automatically from `D2DERR_RECREATE_TARGET` in-worker and preserves latest
//!   state snapshots on the UI component for clean reattachment after DXGI device loss.

#![cfg(windows)]

use std::collections::{HashMap, VecDeque};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};

use nsh_platform_windows::{ComponentContext, NativeComponent, Placement};
use serde_json::{Value, json};
use windows::Win32::{
    Foundation::D2DERR_RECREATE_TARGET,
    Graphics::{
        Direct2D::{
            Common::{
                D2D_RECT_F, D2D_SIZE_U, D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F,
                D2D1_PIXEL_FORMAT,
            },
            D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_BITMAP_OPTIONS_TARGET, D2D1_BITMAP_PROPERTIES1,
            D2D1_DEVICE_CONTEXT_OPTIONS_NONE, D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
            D2D1_DRAW_TEXT_OPTIONS_NO_SNAP, D2D1_FACTORY_TYPE_SINGLE_THREADED,
            D2D1_INTERPOLATION_MODE_LINEAR, D2D1CreateFactory, ID2D1Bitmap1, ID2D1Device,
            ID2D1DeviceContext, ID2D1Factory1, ID2D1SolidColorBrush,
        },
        Direct3D::D3D_DRIVER_TYPE_HARDWARE,
        Direct3D11::{
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11CreateDevice, ID3D11Device,
        },
        DirectComposition::{IDCompositionDesktopDevice, IDCompositionVisual2},
        DirectWrite::{
            DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
            DWRITE_FONT_WEIGHT_BOLD, DWRITE_TEXT_METRICS, DWRITE_WORD_WRAPPING_NO_WRAP,
            DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat,
        },
        Dxgi::{
            Common::{DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
            CreateDXGIFactory2, DXGI_PRESENT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1,
            DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT, IDXGIDevice,
            IDXGIFactory2, IDXGISurface, IDXGISwapChain1,
        },
    },
};
use windows::core::{Interface, w};

use crate::danmaku::{DanmakuEngine, VisibleDanmaku};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const MAX_TEXT_FORMATS: usize = 64;
/// Strictly larger than `DanmakuConfig::max_on_screen` (300) to prevent LRU thrashing.
const MAX_CACHED_BITMAPS: usize = 384;
const MAX_CACHED_BYTES: usize = 48 * 1024 * 1024;
const BITMAP_PAD_DIP: f32 = 4.0;
const MAX_BITMAP_W_PX: u32 = 4096;
const MAX_BITMAP_H_PX: u32 = 512;
const OUTLINE_OFFSETS: [(f32, f32); 5] =
    [(-1.2, 0.0), (1.2, 0.0), (0.0, -1.2), (0.0, 1.2), (1.5, 1.5)];

#[derive(Clone, Copy)]
struct ClockSync {
    position: f64,
    paused: bool,
    rate: f64,
    is_seek: bool,
}

enum OverlayMsg {
    Config(Value),
    Load(Value),
    SyncClock(ClockSync),
    Clear,
    Size(u32, u32),
    Scale(f32),
}

pub struct WindowsDanmakuOverlay {
    ctx: ComponentContext,
    sender: Option<mpsc::Sender<OverlayMsg>>,
    alive: Option<Arc<AtomicBool>>,
    visual: Option<IDCompositionVisual2>,
    swap: Option<IDXGISwapChain1>,
    size: (i32, i32),
    scale_factor: f32,
    latest_config: Option<Value>,
    latest_items: Option<Value>,
    latest_clock: Option<ClockSync>,
}

fn report(ctx: &ComponentContext, code: &str, error: impl std::fmt::Display) {
    ctx.emit("error", json!({"code": code, "detail": error.to_string()}));
}

fn sanitize_scale_factor(value: Option<&Value>) -> Option<f32> {
    let raw = value?.as_f64()?;
    if raw.is_finite() && raw > 0.0 {
        Some((raw as f32).clamp(0.5, 4.0))
    } else {
        None
    }
}

impl WindowsDanmakuOverlay {
    pub fn new(ctx: ComponentContext) -> Self {
        Self {
            ctx,
            sender: None,
            alive: None,
            visual: None,
            swap: None,
            size: (0, 0),
            scale_factor: 1.0,
            latest_config: None,
            latest_items: None,
            latest_clock: None,
        }
    }

    fn reset_dead_worker(&mut self) {
        self.sender = None;
        self.alive = None;
        self.swap = None;
    }

    fn send(&mut self, msg: OverlayMsg) {
        if let Some(tx) = &self.sender
            && tx.send(msg).is_err()
        {
            self.reset_dead_worker();
        }
    }

    fn attach(&mut self, composition: &IDCompositionDesktopDevice) -> Result<IDCompositionVisual2> {
        if self
            .alive
            .as_ref()
            .is_some_and(|a| !a.load(Ordering::Acquire))
        {
            self.reset_dead_worker();
        }

        let visual = unsafe { composition.CreateVisual()? };
        if let Some(swap) = &self.swap {
            unsafe { visual.SetContent(swap)? };
        } else {
            let (device, swap) = create_overlay_swap_chain()?;
            unsafe { visual.SetContent(&swap)? };

            let (tx, rx) = mpsc::channel();
            let alive = Arc::new(AtomicBool::new(true));
            let ctx = self.ctx.clone();
            let worker_swap = swap.clone();
            let worker_alive = alive.clone();

            // Dropping the last sender disconnects the channel and exits the worker.
            // Never join the render worker on the UI thread: Present may depend on it.
            thread::Builder::new()
                .name("nexus-danmaku-win".into())
                .spawn(move || {
                    if let Err(err) = overlay_worker(device, worker_swap, rx) {
                        report(&ctx, "danmakuRenderFailed", err);
                    }
                    worker_alive.store(false, Ordering::Release);
                })?;

            self.swap = Some(swap);
            self.sender = Some(tx);
            self.alive = Some(alive);

            self.send(OverlayMsg::Scale(self.scale_factor));
            if let Some(cfg) = self.latest_config.clone() {
                self.send(OverlayMsg::Config(cfg));
            }
            if let Some(items) = self.latest_items.clone() {
                self.send(OverlayMsg::Load(items));
            }
            if let Some(mut clock) = self.latest_clock {
                clock.is_seek = true;
                self.send(OverlayMsg::SyncClock(clock));
            }
            if self.size.0 > 0 && self.size.1 > 0 {
                self.send(OverlayMsg::Size(self.size.0 as u32, self.size.1 as u32));
            }
        }

        self.visual = Some(visual.clone());
        Ok(visual)
    }
}

impl NativeComponent for WindowsDanmakuOverlay {
    fn composed(&self) -> bool {
        true
    }

    fn visual(&mut self, device: &IDCompositionDesktopDevice) -> Option<IDCompositionVisual2> {
        self.attach(device)
            .map_err(|err| report(&self.ctx, "danmakuRenderFailed", err))
            .ok()
    }

    fn placed(&mut self, at: Option<Placement>) {
        let size = at.as_ref().map_or((0, 0), |p| p.size);
        if let Some(p) = at
            && let Some(v) = &self.visual
            && let Err(err) = unsafe { v.SetTransform2(&p.matrix) }
        {
            report(&self.ctx, "danmakuRenderFailed", err);
        }
        if size != self.size {
            self.size = size;
            self.send(OverlayMsg::Size(size.0.max(0) as u32, size.1.max(0) as u32));
        }
    }

    fn set_prop(&mut self, name: &str, value: Option<&Value>) {
        match name {
            "config" => {
                if let Some(val) = value {
                    self.latest_config = Some(val.clone());
                    self.send(OverlayMsg::Config(val.clone()));
                }
            }
            "scaleFactor" => {
                if let Some(scale) = sanitize_scale_factor(value)
                    && (scale - self.scale_factor).abs() > 1e-3
                {
                    self.scale_factor = scale;
                    self.send(OverlayMsg::Scale(scale));
                }
            }
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &Value) {
        match name {
            "loadDanmaku" => {
                if let Some(items) = args.get("items") {
                    self.latest_items = Some(items.clone());
                    self.send(OverlayMsg::Load(items.clone()));
                }
            }
            "syncClock" => {
                let clock = ClockSync {
                    position: args.get("position").and_then(Value::as_f64).unwrap_or(0.0),
                    paused: args.get("paused").and_then(Value::as_bool).unwrap_or(false),
                    rate: args.get("rate").and_then(Value::as_f64).unwrap_or(1.0),
                    is_seek: args.get("seek").and_then(Value::as_bool).unwrap_or(false),
                };
                self.latest_clock = Some(clock);
                self.send(OverlayMsg::SyncClock(clock));
            }
            "setConfig" => {
                self.latest_config = Some(args.clone());
                self.send(OverlayMsg::Config(args.clone()));
            }
            "clear" => {
                self.latest_items = None;
                self.latest_clock = None;
                self.send(OverlayMsg::Clear);
            }
            _ => {}
        }
    }
}

fn create_overlay_swap_chain() -> Result<(ID3D11Device, IDXGISwapChain1)> {
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
        let device = device.ok_or("D3D11 device unavailable for danmaku overlay")?;
        let factory: IDXGIFactory2 = CreateDXGIFactory2(Default::default())?;
        let desc = DXGI_SWAP_CHAIN_DESC1 {
            Width: 2,
            Height: 2,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
            BufferCount: 2,
            Scaling: DXGI_SCALING_STRETCH,
            SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
            AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
            ..Default::default()
        };
        let swap = factory.CreateSwapChainForComposition(&device, &desc, None)?;
        Ok((device, swap))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct BitmapKey {
    text: Arc<str>,
    color_rgb: u32,
    font_size_tenths: u32,
    dpi_tenths: u32,
}

impl BitmapKey {
    fn from_item(item: &VisibleDanmaku, dpi: f32) -> Self {
        Self {
            text: Arc::clone(&item.text),
            color_rgb: item.color_rgb,
            font_size_tenths: (item.font_size * 10.0).round().max(1.0) as u32,
            dpi_tenths: (dpi * 10.0).round().max(10.0) as u32,
        }
    }
}

#[derive(Clone)]
struct CachedBitmap {
    bitmap: ID2D1Bitmap1,
    logical_w: f32,
    logical_h: f32,
    byte_size: usize,
}

#[derive(Default)]
struct BitmapCache {
    map: HashMap<BitmapKey, CachedBitmap>,
    order: VecDeque<BitmapKey>,
    total_bytes: usize,
}

impl BitmapCache {
    fn touch(&mut self, key: &BitmapKey) {
        if let Some(pos) = self.order.iter().position(|k| k == key)
            && let Some(existing) = self.order.remove(pos)
        {
            self.order.push_back(existing);
        }
    }

    fn get(&mut self, key: &BitmapKey) -> Option<CachedBitmap> {
        let hit = self.map.get(key).cloned()?;
        self.touch(key);
        Some(hit)
    }

    fn insert(&mut self, key: BitmapKey, entry: CachedBitmap) {
        if let Some(prev) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.byte_size);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }

        while (self.map.len() >= MAX_CACHED_BITMAPS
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

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

struct D2DRenderer {
    context: ID2D1DeviceContext,
    dwrite: IDWriteFactory,
    outline_brush: ID2D1SolidColorBrush,
    fill_brush: ID2D1SolidColorBrush,
    target_bitmap: Option<ID2D1Bitmap1>,
    text_formats: HashMap<u32, IDWriteTextFormat>,
    bitmap_cache: BitmapCache,
    applied_size: Option<(u32, u32)>,
    applied_dpi_tenths: Option<u32>,
}

impl D2DRenderer {
    fn new(device: &ID3D11Device) -> Result<Self> {
        unsafe {
            let d2d_factory: ID2D1Factory1 =
                D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let dxgi_device: IDXGIDevice = device.cast()?;
            let d2d_device: ID2D1Device = d2d_factory.CreateDevice(&dxgi_device)?;
            let context = d2d_device.CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)?;
            let dwrite: IDWriteFactory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;

            let outline_brush = context.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 0.0,
                    g: 0.0,
                    b: 0.0,
                    a: 0.85,
                },
                None,
            )?;
            let fill_brush = context.CreateSolidColorBrush(
                &D2D1_COLOR_F {
                    r: 1.0,
                    g: 1.0,
                    b: 1.0,
                    a: 1.0,
                },
                None,
            )?;

            Ok(Self {
                context,
                dwrite,
                outline_brush,
                fill_brush,
                target_bitmap: None,
                text_formats: HashMap::new(),
                bitmap_cache: BitmapCache::default(),
                applied_size: None,
                applied_dpi_tenths: None,
            })
        }
    }

    fn clear_cache(&mut self) {
        self.bitmap_cache.clear();
    }

    fn ensure_size(
        &mut self,
        swap: &IDXGISwapChain1,
        width: u32,
        height: u32,
        scale_factor: f32,
    ) -> Result<bool> {
        let dpi = (96.0 * scale_factor.clamp(0.5, 4.0)).clamp(48.0, 384.0);
        let dpi_tenths = (dpi * 10.0).round() as u32;
        if self.applied_size == Some((width, height))
            && self.applied_dpi_tenths == Some(dpi_tenths)
            && self.target_bitmap.is_some()
        {
            return Ok(false);
        }
        unsafe {
            self.context.SetTarget(None);
            self.target_bitmap = None;
            if self.applied_size != Some((width, height)) {
                swap.ResizeBuffers(
                    0,
                    width,
                    height,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    Default::default(),
                )?;
            }
            let surface: IDXGISurface = swap.GetBuffer(0)?;
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: dpi,
                dpiY: dpi,
                bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                ..Default::default()
            };
            let bitmap = self
                .context
                .CreateBitmapFromDxgiSurface(&surface, Some(&props))?;
            self.context.SetDpi(dpi, dpi);
            self.context.SetTarget(&bitmap);
            self.target_bitmap = Some(bitmap);
            self.applied_size = Some((width, height));
            if self.applied_dpi_tenths != Some(dpi_tenths) {
                self.applied_dpi_tenths = Some(dpi_tenths);
                self.bitmap_cache.clear();
            }
        }
        Ok(true)
    }

    fn text_format(&mut self, font_size: f32) -> Result<IDWriteTextFormat> {
        let key = (font_size * 10.0).round() as u32;
        if let Some(fmt) = self.text_formats.get(&key) {
            return Ok(fmt.clone());
        }
        if self.text_formats.len() >= MAX_TEXT_FORMATS {
            self.text_formats.clear();
        }
        let fmt = unsafe {
            let fmt = self.dwrite.CreateTextFormat(
                w!("Microsoft YaHei UI"),
                None,
                DWRITE_FONT_WEIGHT_BOLD,
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                font_size,
                w!(""),
            )?;
            fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP)?;
            fmt
        };
        self.text_formats.insert(key, fmt.clone());
        Ok(fmt)
    }

    /// Pre-renders a single comment (outline + fill at full opacity) into a cached offscreen
    /// GPU `ID2D1Bitmap1`. Must be called OUTSIDE the main swap-chain `BeginDraw`/`EndDraw`.
    fn rasterize_cached_bitmap(
        &mut self,
        item: &VisibleDanmaku,
        scale_factor: f32,
    ) -> Result<CachedBitmap> {
        let scale = scale_factor.clamp(0.5, 4.0);
        let dpi = (96.0 * scale).clamp(48.0, 384.0);
        let format = self.text_format(item.font_size)?;
        let utf16: Vec<u16> = item.text.encode_utf16().collect();

        let layout = unsafe {
            self.dwrite
                .CreateTextLayout(&utf16, &format, 4096.0, 256.0)?
        };
        let mut metrics = DWRITE_TEXT_METRICS::default();
        unsafe { layout.GetMetrics(&mut metrics)? };

        let logical_w = (metrics.widthIncludingTrailingWhitespace.max(metrics.width)
            + BITMAP_PAD_DIP * 2.0)
            .clamp(8.0, 2048.0);
        let logical_h =
            (metrics.height.max(item.font_size * 1.2) + BITMAP_PAD_DIP * 2.0).clamp(16.0, 256.0);
        let phys_w = (logical_w * scale)
            .ceil()
            .clamp(8.0, MAX_BITMAP_W_PX as f32) as u32;
        let phys_h = (logical_h * scale)
            .ceil()
            .clamp(16.0, MAX_BITMAP_H_PX as f32) as u32;
        let actual_logical_w = phys_w as f32 / scale;
        let actual_logical_h = phys_h as f32 / scale;

        let props = D2D1_BITMAP_PROPERTIES1 {
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: dpi,
            dpiY: dpi,
            bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET,
            ..Default::default()
        };

        let offscreen = unsafe {
            self.context.CreateBitmap(
                D2D_SIZE_U {
                    width: phys_w,
                    height: phys_h,
                },
                None,
                0,
                &props,
            )?
        };

        let draw_options =
            D2D1_DRAW_TEXT_OPTIONS_NO_SNAP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT;

        let draw_result: windows::core::Result<()> = unsafe {
            self.context.SetTarget(&offscreen);
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));

            let layout_right = actual_logical_w + 64.0;
            let layout_bottom = actual_logical_h + 32.0;

            self.outline_brush.SetOpacity(0.85);
            for (dx, dy) in OUTLINE_OFFSETS {
                let rect = D2D_RECT_F {
                    left: BITMAP_PAD_DIP + dx,
                    top: BITMAP_PAD_DIP + dy,
                    right: layout_right + dx,
                    bottom: layout_bottom + dy,
                };
                self.context.DrawText(
                    &utf16,
                    &format,
                    &rect,
                    &self.outline_brush,
                    draw_options,
                    Default::default(),
                );
            }

            let r = ((item.color_rgb >> 16) & 0xFF) as f32 / 255.0;
            let g = ((item.color_rgb >> 8) & 0xFF) as f32 / 255.0;
            let b = (item.color_rgb & 0xFF) as f32 / 255.0;
            self.fill_brush.SetColor(&D2D1_COLOR_F { r, g, b, a: 1.0 });
            self.fill_brush.SetOpacity(1.0);

            let rect = D2D_RECT_F {
                left: BITMAP_PAD_DIP,
                top: BITMAP_PAD_DIP,
                right: layout_right,
                bottom: layout_bottom,
            };
            self.context.DrawText(
                &utf16,
                &format,
                &rect,
                &self.fill_brush,
                draw_options,
                Default::default(),
            );
            self.context.EndDraw(None, None)
        };

        // Always restore main swap-chain target before propagating errors.
        unsafe {
            if let Some(target) = &self.target_bitmap {
                self.context.SetTarget(target);
            } else {
                self.context.SetTarget(None);
            }
        }
        draw_result?;

        let byte_size = (phys_w as usize)
            .saturating_mul(phys_h as usize)
            .saturating_mul(4);

        Ok(CachedBitmap {
            bitmap: offscreen,
            logical_w: actual_logical_w,
            logical_h: actual_logical_h,
            byte_size,
        })
    }

    fn render_frame(
        &mut self,
        swap: &IDXGISwapChain1,
        visible: &[VisibleDanmaku],
        scale_factor: f32,
    ) -> Result<bool> {
        let dpi = (96.0 * scale_factor.clamp(0.5, 4.0)).clamp(48.0, 384.0);

        // Step 1: Resolve/populate offscreen bitmap cache outside the main BeginDraw block.
        let mut draw_list: Vec<(CachedBitmap, f32, f32, f32)> = Vec::with_capacity(visible.len());
        for item in visible {
            let key = BitmapKey::from_item(item, dpi);
            let cached = if let Some(hit) = self.bitmap_cache.get(&key) {
                hit
            } else {
                match self.rasterize_cached_bitmap(item, scale_factor) {
                    Ok(entry) => {
                        self.bitmap_cache.insert(key, entry.clone());
                        entry
                    }
                    Err(err) => {
                        if is_recreate_target_error(&err) {
                            return Err(err);
                        }
                        continue;
                    }
                }
            };
            draw_list.push((cached, item.x, item.y, item.opacity));
        }

        // Step 2: Composite all visible comments with a single GPU DrawBitmap per item.
        unsafe {
            if let Some(target) = &self.target_bitmap {
                self.context.SetTarget(target);
            }
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));

            for (entry, x, y, opacity) in &draw_list {
                let dest = D2D_RECT_F {
                    left: *x - BITMAP_PAD_DIP,
                    top: *y - BITMAP_PAD_DIP,
                    right: *x - BITMAP_PAD_DIP + entry.logical_w,
                    bottom: *y - BITMAP_PAD_DIP + entry.logical_h,
                };
                self.context.DrawBitmap(
                    &entry.bitmap,
                    Some(&dest),
                    *opacity,
                    D2D1_INTERPOLATION_MODE_LINEAR,
                    None,
                    None,
                );
            }

            self.context.EndDraw(None, None)?;
            let status = swap.Present(1, DXGI_PRESENT(0));
            status.ok()?;
            // DXGI_STATUS_OCCLUDED (0x087A0001) is S_OK-family but does not wait for VSync.
            Ok(status.0 != 0)
        }
    }
}

fn is_recreate_target_error(err: &Box<dyn std::error::Error>) -> bool {
    err.downcast_ref::<windows::core::Error>()
        .is_some_and(|e| e.code() == D2DERR_RECREATE_TARGET)
}

fn apply_message(
    msg: OverlayMsg,
    engine: &mut DanmakuEngine,
    renderer: &mut D2DRenderer,
    size: &mut (u32, u32),
    scale_factor: &mut f32,
    dirty: &mut bool,
    last_frame_had_visible: bool,
) {
    match msg {
        OverlayMsg::Config(val) => {
            engine.apply_config_json(&val);
            *dirty = true;
        }
        OverlayMsg::Load(items) => {
            renderer.clear_cache();
            engine.load_json(&items);
            *dirty = true;
        }
        OverlayMsg::SyncClock(sync) => {
            let changed = engine.sync_clock(
                sync.position,
                sync.paused,
                sync.rate,
                sync.is_seek,
                Instant::now(),
            );
            if changed && (sync.is_seek || engine.has_active() || last_frame_had_visible) {
                *dirty = true;
            }
        }
        OverlayMsg::Clear => {
            renderer.clear_cache();
            engine.clear();
            *dirty = true;
        }
        OverlayMsg::Size(w, h) => {
            if *size != (w, h) {
                *size = (w, h);
                *dirty = true;
            }
        }
        OverlayMsg::Scale(s) => {
            let clamped = s.clamp(0.5, 4.0);
            if (*scale_factor - clamped).abs() > 1e-3 {
                *scale_factor = clamped;
                *dirty = true;
            }
        }
    }
}

fn overlay_worker(
    device: ID3D11Device,
    swap: IDXGISwapChain1,
    rx: mpsc::Receiver<OverlayMsg>,
) -> Result<()> {
    let mut renderer = D2DRenderer::new(&device)?;
    let mut engine = DanmakuEngine::default();
    let mut size: (u32, u32) = (0, 0);
    let mut scale_factor: f32 = 1.0;
    let mut dirty = false;
    let mut last_frame_had_visible = false;

    loop {
        // Drain all pending UI messages before stepping the frame.
        loop {
            match rx.try_recv() {
                Ok(msg) => apply_message(
                    msg,
                    &mut engine,
                    &mut renderer,
                    &mut size,
                    &mut scale_factor,
                    &mut dirty,
                    last_frame_had_visible,
                ),
                Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }

        let (w, h) = size;
        let logical_w = w as f32 / scale_factor;
        let logical_h = h as f32 / scale_factor;
        let viewport_ready = w > 1 && h > 1 && logical_w > 1.0 && logical_h > 1.0;
        let mut occluded = false;
        let mut presented_this_iter = false;

        if viewport_ready {
            if renderer.ensure_size(&swap, w, h, scale_factor)? {
                dirty = true;
            }

            let now = Instant::now();
            let active_or_due = engine.next_wake_delay_ms(now) == Some(0);
            let should_draw =
                dirty || active_or_due || (last_frame_had_visible && !engine.clock.is_paused());

            if should_draw {
                let visible = engine.step(logical_w, logical_h, now);
                let has_visible = !visible.is_empty();
                if has_visible || last_frame_had_visible || dirty {
                    match renderer.render_frame(&swap, &visible, scale_factor) {
                        Ok(is_occluded) => {
                            occluded = is_occluded;
                            presented_this_iter = true;
                        }
                        Err(err) if is_recreate_target_error(&err) => {
                            // Recover in-place from D2D target loss (e.g. display mode/HDR switch).
                            renderer = D2DRenderer::new(&device)?;
                            dirty = true;
                            occluded = true;
                            continue;
                        }
                        Err(err) => return Err(err),
                    }
                }
                last_frame_had_visible = has_visible;
                dirty = false;
            }
        } else {
            dirty = false;
        }

        let wait_result = if !viewport_ready {
            rx.recv().map(Some).map_err(|_| ())
        } else {
            match engine.next_wake_delay_ms(Instant::now()) {
                Some(0) => {
                    // Never tight-spin when Present was skipped or occluded.
                    if occluded || !presented_this_iter {
                        match rx.recv_timeout(Duration::from_millis(16)) {
                            Ok(msg) => Ok(Some(msg)),
                            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
                            Err(mpsc::RecvTimeoutError::Disconnected) => Err(()),
                        }
                    } else {
                        Ok(None)
                    }
                }
                Some(delay_ms) => match rx.recv_timeout(Duration::from_millis(delay_ms)) {
                    Ok(msg) => Ok(Some(msg)),
                    Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
                    Err(mpsc::RecvTimeoutError::Disconnected) => Err(()),
                },
                None => rx.recv().map(Some).map_err(|_| ()),
            }
        };

        match wait_result {
            Ok(Some(msg)) => apply_message(
                msg,
                &mut engine,
                &mut renderer,
                &mut size,
                &mut scale_factor,
                &mut dirty,
                last_frame_had_visible,
            ),
            Ok(None) => {}
            Err(()) => return Ok(()),
        }
    }
}
