//! Transparent DirectComposition + Direct2D/DirectWrite danmaku overlay (`nexus/danmaku-overlay`).
//!
//! Renders scrolling and pinned comments onto a premultiplied-alpha DXGI composition
//! swap chain so NSH composites the overlay cleanly above the video surface (including
//! HDR10 / Dolby Vision swap chains) and below OSD controls.

#![cfg(windows)]

use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};

use nsh_platform_windows::{ComponentContext, NativeComponent, Placement};
use serde_json::{Value, json};
use windows::Win32::Graphics::{
    Direct2D::{
        Common::{D2D_RECT_F, D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT},
        D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_BITMAP_OPTIONS_TARGET, D2D1_BITMAP_PROPERTIES1,
        D2D1_DEVICE_CONTEXT_OPTIONS_NONE, D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT,
        D2D1_DRAW_TEXT_OPTIONS_NO_SNAP, D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1CreateFactory,
        ID2D1Bitmap1, ID2D1Device, ID2D1DeviceContext, ID2D1Factory1, ID2D1SolidColorBrush,
    },
    Direct3D::D3D_DRIVER_TYPE_HARDWARE,
    Direct3D11::{D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, D3D11CreateDevice, ID3D11Device},
    DirectComposition::{IDCompositionDesktopDevice, IDCompositionVisual2},
    DirectWrite::{
        DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
        DWRITE_FONT_WEIGHT_BOLD, DWRITE_WORD_WRAPPING_NO_WRAP, DWriteCreateFactory,
        IDWriteFactory, IDWriteTextFormat,
    },
    Dxgi::{
        Common::{
            DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
        },
        CreateDXGIFactory2, DXGI_PRESENT, DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1,
        DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT, IDXGIDevice,
        IDXGIFactory2, IDXGISurface, IDXGISwapChain1,
    },
};
use windows::core::{HSTRING, Interface, w};

use crate::danmaku::{DanmakuEngine, VisibleDanmaku};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const MAX_TEXT_FORMATS: usize = 64;
const OUTLINE_OFFSETS: [(f32, f32); 5] = [
    (-1.2, 0.0),
    (1.2, 0.0),
    (0.0, -1.2),
    (0.0, 1.2),
    (1.5, 1.5),
];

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
}

pub struct WindowsDanmakuOverlay {
    ctx: ComponentContext,
    sender: Option<mpsc::Sender<OverlayMsg>>,
    alive: Option<Arc<AtomicBool>>,
    visual: Option<IDCompositionVisual2>,
    swap: Option<IDXGISwapChain1>,
    size: (i32, i32),
    latest_config: Option<Value>,
    pending_items: Option<Value>,
    pending_clock: Option<ClockSync>,
}

fn report(ctx: &ComponentContext, code: &str, error: impl std::fmt::Display) {
    ctx.emit("error", json!({"code": code, "detail": error.to_string()}));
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
            latest_config: None,
            pending_items: None,
            pending_clock: None,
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

            if let Some(cfg) = self.latest_config.clone() {
                self.send(OverlayMsg::Config(cfg));
            }
            if let Some(items) = self.pending_items.take() {
                self.send(OverlayMsg::Load(items));
            }
            if let Some(clock) = self.pending_clock.take() {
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
        if name == "config"
            && let Some(val) = value
        {
            self.latest_config = Some(val.clone());
            self.send(OverlayMsg::Config(val.clone()));
        }
    }

    fn command(&mut self, name: &str, args: &Value) {
        match name {
            "loadDanmaku" => {
                if let Some(items) = args.get("items") {
                    if self.sender.is_none() {
                        self.pending_items = Some(items.clone());
                    } else {
                        self.send(OverlayMsg::Load(items.clone()));
                    }
                }
            }
            "syncClock" => {
                let clock = ClockSync {
                    position: args.get("position").and_then(Value::as_f64).unwrap_or(0.0),
                    paused: args.get("paused").and_then(Value::as_bool).unwrap_or(false),
                    rate: args.get("rate").and_then(Value::as_f64).unwrap_or(1.0),
                    is_seek: args.get("seek").and_then(Value::as_bool).unwrap_or(false),
                };
                if self.sender.is_none() {
                    self.pending_clock = Some(clock);
                } else {
                    self.send(OverlayMsg::SyncClock(clock));
                }
            }
            "setConfig" => {
                self.latest_config = Some(args.clone());
                self.send(OverlayMsg::Config(args.clone()));
            }
            "clear" => {
                self.pending_items = None;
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

struct D2DRenderer {
    context: ID2D1DeviceContext,
    dwrite: IDWriteFactory,
    outline_brush: ID2D1SolidColorBrush,
    fill_brush: ID2D1SolidColorBrush,
    target_bitmap: Option<ID2D1Bitmap1>,
    text_formats: HashMap<u32, IDWriteTextFormat>,
    applied_size: Option<(u32, u32)>,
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
                applied_size: None,
            })
        }
    }

    fn ensure_size(&mut self, swap: &IDXGISwapChain1, width: u32, height: u32) -> Result<bool> {
        if self.applied_size == Some((width, height)) && self.target_bitmap.is_some() {
            return Ok(false);
        }
        unsafe {
            self.context.SetTarget(None);
            self.target_bitmap = None;
            swap.ResizeBuffers(
                0,
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                Default::default(),
            )?;
            let surface: IDXGISurface = swap.GetBuffer(0)?;
            let props = D2D1_BITMAP_PROPERTIES1 {
                pixelFormat: D2D1_PIXEL_FORMAT {
                    format: DXGI_FORMAT_B8G8R8A8_UNORM,
                    alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                },
                dpiX: 96.0,
                dpiY: 96.0,
                bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                ..Default::default()
            };
            let bitmap = self
                .context
                .CreateBitmapFromDxgiSurface(&surface, Some(&props))?;
            self.context.SetTarget(&bitmap);
            self.target_bitmap = Some(bitmap);
            self.applied_size = Some((width, height));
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

    fn render_frame(
        &mut self,
        swap: &IDXGISwapChain1,
        visible: &[VisibleDanmaku],
        viewport_w: f32,
        viewport_h: f32,
    ) -> Result<bool> {
        unsafe {
            self.context.BeginDraw();
            self.context.Clear(Some(&D2D1_COLOR_F {
                r: 0.0,
                g: 0.0,
                b: 0.0,
                a: 0.0,
            }));

            let draw_options =
                D2D1_DRAW_TEXT_OPTIONS_NO_SNAP | D2D1_DRAW_TEXT_OPTIONS_ENABLE_COLOR_FONT;

            for item in visible {
                let Ok(format) = self.text_format(item.font_size) else {
                    continue;
                };
                let wide = HSTRING::from(item.text.as_str());
                let slice = wide.as_wide();
                let layout_right = (viewport_w + 4096.0).max(item.x + 4096.0);
                let layout_bottom = (item.y + item.font_size * 1.8).min(viewport_h + 256.0);

                self.outline_brush.SetOpacity(0.85 * item.opacity);
                for (dx, dy) in OUTLINE_OFFSETS {
                    let rect = D2D_RECT_F {
                        left: item.x + dx,
                        top: item.y + dy,
                        right: layout_right + dx,
                        bottom: layout_bottom + dy,
                    };
                    self.context.DrawText(
                        slice,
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
                self.fill_brush.SetOpacity(item.opacity);

                let rect = D2D_RECT_F {
                    left: item.x,
                    top: item.y,
                    right: layout_right,
                    bottom: layout_bottom,
                };
                self.context.DrawText(
                    slice,
                    &format,
                    &rect,
                    &self.fill_brush,
                    draw_options,
                    Default::default(),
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

fn apply_message(
    msg: OverlayMsg,
    engine: &mut DanmakuEngine,
    size: &mut (u32, u32),
    dirty: &mut bool,
) {
    match msg {
        OverlayMsg::Config(val) => {
            engine.apply_config_json(&val);
            *dirty = true;
        }
        OverlayMsg::Load(items) => {
            engine.load_json(&items);
            *dirty = true;
        }
        OverlayMsg::SyncClock(sync) => {
            engine
                .clock
                .sync(sync.position, sync.paused, sync.rate, Instant::now());
            if sync.is_seek {
                engine.seek_to(sync.position);
            }
            *dirty = true;
        }
        OverlayMsg::Clear => {
            engine.clear();
            *dirty = true;
        }
        OverlayMsg::Size(w, h) => {
            if *size != (w, h) {
                *size = (w, h);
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
    let mut dirty = false;
    let mut last_frame_had_visible = false;

    loop {
        // Drain all pending UI messages before stepping the frame.
        loop {
            match rx.try_recv() {
                Ok(msg) => apply_message(msg, &mut engine, &mut size, &mut dirty),
                Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }

        let (w, h) = size;
        let mut occluded = false;

        if w > 0 && h > 0 {
            if renderer.ensure_size(&swap, w, h)? {
                dirty = true;
            }

            let now = Instant::now();
            let active_or_due = engine.next_wake_delay_ms(now) == Some(0);
            let should_draw =
                dirty || active_or_due || (last_frame_had_visible && !engine.clock.is_paused());

            if should_draw {
                let visible = engine.step(w as f32, h as f32, now);
                let has_visible = !visible.is_empty();
                if has_visible || last_frame_had_visible || dirty {
                    occluded = renderer.render_frame(&swap, &visible, w as f32, h as f32)?;
                }
                last_frame_had_visible = has_visible;
                dirty = false;
            }
        } else {
            dirty = false;
        }

        let wait_result = if size.0 == 0 || size.1 == 0 {
            rx.recv().map(Some).map_err(|_| ())
        } else {
            match engine.next_wake_delay_ms(Instant::now()) {
                Some(0) => {
                    if occluded {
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
            Ok(Some(msg)) => apply_message(msg, &mut engine, &mut size, &mut dirty),
            Ok(None) => {}
            Err(()) => return Ok(()),
        }
    }
}
