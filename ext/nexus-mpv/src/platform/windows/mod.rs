//! Windows libmpv surface. NSH composites this DXGI swap chain in the
//! normal view order, so the TSX transport controls stay above the video.
mod danmaku_overlay;
mod hdr;

use crate::{mpv::*, playback::*};
use nsh_platform_windows::{ComponentContext, NativeComponent, Placement};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    ffi::c_void,
    ptr,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    Win32::Graphics::{
        Direct3D::D3D_DRIVER_TYPE_HARDWARE,
        Direct3D11::*,
        DirectComposition::*,
        Dxgi::{Common::*, *},
    },
    core::Interface,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub fn register_components(components: &nsh_platform_windows::Components) {
    components.register(
        "nexus/mpv-surface",
        Rc::new(|ctx| Box::new(WindowsSurface::new(ctx))),
    );
    components.register(
        "nexus/danmaku-overlay",
        Rc::new(|ctx| Box::new(danmaku_overlay::WindowsDanmakuOverlay::new(ctx))),
    );
}

#[derive(Clone)]
struct Options {
    hwdec: String,
    cache_max_mb: u64,
    fonts: String,
    config: String,
    shaders: Vec<String>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            hwdec: String::new(),
            cache_max_mb: DEFAULT_CACHE_MAX_MB,
            fonts: String::new(),
            config: String::new(),
            shaders: Vec::new(),
        }
    }
}

enum Message {
    Load(LoadRequest),
    Command(String, Value),
    Property(&'static str, String),
    Size(u32, u32),
    Window(usize),
}

pub struct WindowsSurface {
    ctx: ComponentContext,
    options: Options,
    pending: Option<LoadRequest>,
    sender: Option<mpsc::Sender<Message>>,
    alive: Option<Arc<AtomicBool>>,
    visual: Option<IDCompositionVisual2>,
    swap: Option<IDXGISwapChain1>,
    size: (i32, i32),
    window: usize,
}

fn report(ctx: &ComponentContext, code: &str, error: impl std::fmt::Display) {
    ctx.emit("error", json!({"code": code, "detail": error.to_string()}));
}

impl WindowsSurface {
    pub fn new(ctx: ComponentContext) -> Self {
        Self {
            ctx,
            options: Options::default(),
            pending: None,
            sender: None,
            alive: None,
            visual: None,
            swap: None,
            size: (0, 0),
            window: 0,
        }
    }

    fn reset_dead_session(&mut self) {
        self.sender = None;
        self.alive = None;
        self.swap = None;
    }

    fn send(&mut self, message: Message) {
        if let Some(tx) = &self.sender
            && tx.send(message).is_err()
        {
            self.reset_dead_session();
        }
    }

    fn attach(&mut self, composition: &IDCompositionDesktopDevice) -> Result<IDCompositionVisual2> {
        // A move to a different NSH window needs a new visual, not a new session.
        // If the previous session died (e.g. DXGI device lost / TDR), recreate it.
        if self
            .alive
            .as_ref()
            .is_some_and(|a| !a.load(Ordering::Acquire))
        {
            self.reset_dead_session();
        }

        let visual = unsafe { composition.CreateVisual()? };
        if let Some(swap) = &self.swap {
            unsafe { visual.SetContent(swap)? };
        } else {
            let (device, swap) = create_swap_chain()?;
            unsafe { visual.SetContent(&swap)? };
            let (tx, rx) = mpsc::channel();
            let alive = Arc::new(AtomicBool::new(true));
            let ctx = self.ctx.clone();
            let options = self.options.clone();
            let target = swap.clone();
            let session_alive = alive.clone();
            // Dropping the last sender closes the session. Never join the
            // render worker from the UI thread: Present may need that thread.
            thread::Builder::new()
                .name("nexus-mpv-control".into())
                .spawn(move || {
                    if let Err(err) =
                        session(&ctx, options, device, target, rx, session_alive.clone())
                    {
                        report(&ctx, "initFailed", err);
                    }
                    session_alive.store(false, Ordering::Release);
                })?;
            self.swap = Some(swap);
            self.sender = Some(tx);
            self.alive = Some(alive);
            if self.window != 0 {
                self.send(Message::Window(self.window));
            }
            if self.size.0 > 0 && self.size.1 > 0 {
                self.send(Message::Size(self.size.0 as u32, self.size.1 as u32));
            }
            if let Some(load) = self.pending.take() {
                self.send(Message::Load(load));
            }
        }
        self.visual = Some(visual.clone());
        Ok(visual)
    }
}

impl NativeComponent for WindowsSurface {
    fn composed(&self) -> bool {
        true
    }
    fn visual(&mut self, device: &IDCompositionDesktopDevice) -> Option<IDCompositionVisual2> {
        self.attach(device)
            .map_err(|err| report(&self.ctx, "renderContextFailed", err))
            .ok()
    }
    fn placed(&mut self, at: Option<Placement>) {
        let size = at.as_ref().map_or((0, 0), |p| p.size);
        if let Some(p) = at
            && self.visual.is_some()
        {
            // GetActiveWindow is local to NSH's UI thread. Keep the last
            // host when the user switches focus to a different application.
            let hwnd = unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetActiveWindow() };
            let window = hwnd.0 as usize;
            if window != 0 && window != self.window {
                self.window = window;
                self.send(Message::Window(window));
            }
            if let Some(v) = &self.visual
                && let Err(err) = unsafe { v.SetTransform2(&p.matrix) }
            {
                report(&self.ctx, "renderContextFailed", err);
            }
        }
        if size != self.size {
            self.size = size;
            self.send(Message::Size(size.0.max(0) as u32, size.1.max(0) as u32));
        }
    }
    fn set_prop(&mut self, name: &str, value: Option<&Value>) {
        let text = value.and_then(Value::as_str).unwrap_or("").trim();
        match name {
            "hwdec" => {
                self.options.hwdec = if text.is_empty() { "auto-safe" } else { text }.into();
                self.send(Message::Property("hwdec", self.options.hwdec.clone()));
            }
            "cacheMaxMb" => {
                self.options.cache_max_mb = sanitize_cache_max_mb(value);
                let (max_bytes, max_back_bytes) = demuxer_cache_limits(self.options.cache_max_mb);
                self.send(Message::Property("demuxer-max-bytes", max_bytes));
                self.send(Message::Property("demuxer-max-back-bytes", max_back_bytes));
            }
            "subFontsDir" => {
                self.options.fonts = text.into();
                self.send(Message::Property("sub-fonts-dir", text.into()));
            }
            "mpvConfigDir" => self.options.config = text.into(),
            "initialShaders" => self.options.shaders = parse_shader_list(value),
            _ => {}
        }
    }
    fn command(&mut self, name: &str, args: &Value) {
        match name {
            "load" => {
                if let Some(req) = parse_load_request(args) {
                    if self.sender.is_none() {
                        self.pending = Some(req);
                    } else {
                        self.send(Message::Load(req));
                    }
                }
            }
            "stop" if self.sender.is_none() => self.pending = None,
            "setShaders" if self.sender.is_none() => {
                self.options.shaders = parse_shader_list(args.get("shaders"))
            }
            _ => self.send(Message::Command(name.into(), args.clone())),
        }
    }
}

fn create_swap_chain() -> Result<(ID3D11Device, IDXGISwapChain1)> {
    let mut device = None;
    // Keep mpv's immediate context independent of the host's Direct2D state.
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )?;
        let device = device.ok_or("D3D11 device unavailable")?;
        // D3D11VA hardware decode and mpv's render thread share this device concurrently.
        if let Ok(multithread) = device.cast::<ID3D11Multithread>() {
            let _ = multithread.SetMultithreadProtected(true);
        }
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
            AlphaMode: DXGI_ALPHA_MODE_IGNORE,
            ..Default::default()
        };
        let swap = factory.CreateSwapChainForComposition(&device, &desc, None)?;
        Ok((device, swap))
    }
}

struct Client(*mut mpv_handle);
impl Drop for Client {
    fn drop(&mut self) {
        unsafe { mpv_terminate_destroy(self.0) }
    }
}

fn session(
    ctx: &ComponentContext,
    options: Options,
    device: ID3D11Device,
    swap: IDXGISwapChain1,
    rx: mpsc::Receiver<Message>,
    alive: Arc<AtomicBool>,
) -> Result<()> {
    let handle = unsafe { mpv_create() };
    if handle.is_null() {
        ctx.emit("error", json!({"code":"createPlayerFailed"}));
        return Ok(());
    }
    let _client = Client(handle);
    let hwdec = if options.hwdec.is_empty() {
        "auto-safe"
    } else {
        &options.hwdec
    };
    let external = initialize_player(
        handle,
        hwdec,
        options.cache_max_mb,
        &options.fonts,
        &options.config,
        &options.shaders,
        ctx,
    )?;
    observe_playback(handle);
    let pending = Arc::new(Mutex::new(PendingAfterLoads::default()));
    let sessions = Arc::new(Mutex::new(HashMap::new()));
    let mut client = HandlePtr::new(handle);
    if !external {
        client.initial_shaders = options.shaders;
    }
    let client = Arc::new(client);
    let mut output = hdr::Output::new(handle);
    let target = Mutex::new(hdr::Target::default());
    // Client must outlive both the event reader and the render context.
    thread::scope(|scope| {
        let (sizes, changes) = mpsc::channel();
        let (ready, started) = mpsc::channel();
        let renderer = client.clone();
        let running = alive.clone();
        let target = &target;
        scope.spawn(move || {
            if let Err(err) = render_loop(renderer, device, swap, changes, ready, target) {
                report(ctx, "renderContextFailed", err);
            }
            running.store(false, Ordering::Release);
        });
        let Ok(render_wake) = started.recv() else {
            return;
        };
        let events = (
            client.clone(),
            alive.clone(),
            ctx.clone(),
            pending.clone(),
            sessions.clone(),
        );
        scope.spawn(move || run_mpv_event_loop(events.0, events.1, events.2, events.3, events.4));
        ctx.emit(
            "ready",
            json!({"backend":"d3d11","apiVersion":client_api_version_string()}),
        );
        let mut refresh = Instant::now();
        while alive.load(Ordering::Acquire) {
            if Instant::now() >= refresh {
                if output.refresh(handle, target, ctx) {
                    let _ = render_wake.try_send(());
                }
                refresh = Instant::now() + Duration::from_millis(500);
            }
            let msg = match rx.recv_timeout(refresh.saturating_duration_since(Instant::now())) {
                Ok(msg) => msg,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            };
            match msg {
                Message::Window(window) => {
                    output.set_window(window);
                    refresh = Instant::now();
                }
                Message::Size(w, h) => {
                    if sizes.send((w, h)).is_err() {
                        break;
                    }
                    let _ = render_wake.try_send(());
                }
                Message::Load(req) => {
                    output.begin_load(handle, req.session_tag());
                    target.lock().unwrap_or_else(|e| e.into_inner()).presented = false;
                    apply_load_request_raw(&client, &pending, &sessions, &req, ctx);
                    refresh = Instant::now() + Duration::from_millis(80);
                }
                Message::Property(name, value) => {
                    let _ = unsafe { set_property_str(handle, name, &value) };
                }
                Message::Command(name, args) if name == "setShaders" && !external => {
                    client.queue_shaders(parse_shader_list(args.get("shaders")));
                }
                Message::Command(name, args) => playback_command(&client, &name, &args),
            }
        }
        alive.store(false, Ordering::Release);
        unsafe { mpv_wakeup(handle) };
        drop(sizes);
        let _ = render_wake.try_send(());
    });
    Ok(())
}

// libmpv v0.42.0 render.h and render_d3d11.h. Both backend parameters
// contain a single borrowed COM pointer, valid for the duration of the call.
const SKIP_RENDERING: i32 = 13;
const D3D11_INIT: i32 = 21;
const D3D11_FBO: i32 = 22;
#[repr(C)]
struct D3DParam {
    object: *mut c_void,
}
fn param(type_: i32, data: *mut c_void) -> mpv_render_param {
    mpv_render_param { type_, data }
}
fn end() -> mpv_render_param {
    param(MPV_RENDER_PARAM_INVALID, ptr::null_mut())
}
fn check(rc: i32) -> Result<()> {
    if rc < 0 {
        return Err(error_message(rc).into());
    }
    Ok(())
}

struct Renderer {
    raw: *mut mpv_render_context,
    wake: Box<mpsc::SyncSender<()>>,
}
impl Drop for Renderer {
    fn drop(&mut self) {
        unsafe {
            mpv_render_context_set_update_callback(self.raw, None, ptr::null_mut());
            mpv_render_context_free(self.raw);
        }
    }
}

unsafe extern "C" fn wake(ctx: *mut c_void) {
    // The receiver drains all pending changes. A full slot already guarantees a wake.
    let sender = unsafe { &*ctx.cast::<mpsc::SyncSender<()>>() };
    let _ = sender.try_send(());
}

fn render_loop(
    client: Arc<HandlePtr>,
    device: ID3D11Device,
    swap: IDXGISwapChain1,
    changes: mpsc::Receiver<(u32, u32)>,
    ready: mpsc::Sender<mpsc::SyncSender<()>>,
    target: &Mutex<hdr::Target>,
) -> Result<()> {
    // Only this thread touches the immediate context. All blocking libmpv
    // client operations run on the control and event threads.
    unsafe {
        let mut init = D3DParam {
            object: device.as_raw(),
        };
        let mut params = [
            param(
                MPV_RENDER_PARAM_API_TYPE,
                c"d3d11".as_ptr().cast_mut().cast(),
            ),
            param(D3D11_INIT, ptr::from_mut(&mut init).cast()),
            end(),
        ];
        let mut raw = ptr::null_mut();
        check(mpv_render_context_create(
            &mut raw,
            client.raw,
            params.as_mut_ptr(),
        ))?;
        // Keep notifications separate from the thread-wide park token, which
        // other blocking calls during render/Present can consume.
        let (notify, updates) = mpsc::sync_channel(1);
        let mut renderer = Renderer {
            raw,
            wake: Box::new(notify.clone()),
        };
        mpv_render_context_set_update_callback(
            raw,
            Some(wake),
            ptr::from_mut(&mut *renderer.wake).cast(),
        );
        ready.send(notify)?;
        let mut size = (0, 0);
        let mut applied = None;
        let mut pending_present = 0;
        loop {
            loop {
                match changes.try_recv() {
                    Ok(new_size) => size = new_size,
                    Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
                    Err(mpsc::TryRecvError::Empty) => break,
                }
            }
            let (w, h) = size;
            let mut visible = w > 0 && h > 0;
            let mut redraw = false;
            if !visible {
                applied = None;
            } else {
                // `target` is never held across libmpv FFI, so locking here cannot
                // deadlock and prevents dropped resizes or skipped presents.
                let mut next = target.lock().unwrap_or_else(|e| e.into_inner());
                if next.failure.is_none() && applied != Some((size, next.peak)) {
                    redraw = true;
                    match hdr::resize(&swap, w, h, next.peak.is_some()) {
                        Ok(()) => applied = Some((size, next.peak)),
                        Err(e) if next.peak.is_some() => {
                            next.failure = Some(e.to_string());
                            // Force an SDR resize after the control thread restores mpv.
                            applied = None;
                        }
                        Err(e) => return Err(e),
                    }
                }
                visible = next.failure.is_none();
            }
            let ticket = client.gate.ticket();
            let fresh = mpv_render_context_update(raw) & MPV_RENDER_UPDATE_FRAME != 0;
            if fresh && ticket != 0 && has_next_frame(raw) {
                pending_present = ticket;
            }
            if fresh && !visible {
                let mut skip = 1i32;
                let mut args = [
                    param(SKIP_RENDERING, ptr::from_mut(&mut skip).cast()),
                    end(),
                ];
                check(mpv_render_context_render(raw, args.as_mut_ptr()))?;
            } else if visible && (fresh || redraw || pending_present != 0) {
                let texture: ID3D11Texture2D = swap.GetBuffer(0)?;
                let mut fbo = D3DParam {
                    object: texture.as_raw(),
                };
                let mut args = [param(D3D11_FBO, ptr::from_mut(&mut fbo).cast()), end()];
                check(mpv_render_context_render(raw, args.as_mut_ptr()))?;
                // mpv already paces frames. Waiting for vblank here stalls
                // playback when the compositor throttles the window.
                let mut next = target.lock().unwrap_or_else(|e| e.into_inner());
                if applied == Some((size, next.peak)) {
                    let status = swap.Present(0, Default::default());
                    status.ok()?;
                    // DXGI_STATUS_OCCLUDED is successful but presented no frame.
                    if status.0 == 0 {
                        next.presented = true;
                        if pending_present != 0 {
                            client.submitted(std::mem::take(&mut pending_present));
                        }
                    }
                }
            }
            if visible && pending_present != 0 {
                // An occluded, paused VO may never send a second update.
                if matches!(
                    updates.recv_timeout(Duration::from_millis(200)),
                    Err(mpsc::RecvTimeoutError::Disconnected)
                ) {
                    return Ok(());
                }
            } else {
                updates.recv()?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a D3D11 adapter and the bundled libmpv"]
    fn paused_video_submits_first_frame_and_shader_redraw() {
        let (device, swap) = create_swap_chain().unwrap();
        let h = unsafe { mpv_create() };
        assert!(!h.is_null());
        let _client = Client(h);
        unsafe {
            set_option_str(h, "vo", "libmpv").unwrap();
            set_option_str(h, "ao", "null").unwrap();
            set_option_str(h, "pause", "yes").unwrap();
            configure_shader_cache(h, "d3d11");
            check(mpv_initialize(h)).unwrap();
        }
        let player = Arc::new(HandlePtr::new(h));
        let target = Mutex::new(hdr::Target::default());
        thread::scope(|scope| {
            let (sizes, changes) = mpsc::channel();
            let (ready, started) = mpsc::channel();
            let renderer = player.clone();
            let target = &target;
            scope.spawn(move || {
                render_loop(renderer, device, swap, changes, ready, target).unwrap();
            });
            let notify = started.recv().unwrap();
            sizes.send((640, 360)).unwrap();
            let _ = notify.try_send(());
            let tag = SessionTag::default();
            let generation = player.gate.begin(tag, false);
            let result = (|| -> Result<()> {
                unsafe {
                    run_command(h, &["loadfile", "av://lavfi:testsrc2=size=320x180"])?;
                }
                for stage in 0..3 {
                    if stage != 0 {
                        let generation = player.gate.switch(tag, false).ok_or("no active video")?;
                        let dir = resolve_builtin_shaders_dir().ok_or("no shader directory")?;
                        let shaders = if stage == 1 {
                            vec!["ArtCNN_C4F16.glsl".into()]
                        } else {
                            vec![]
                        };
                        unsafe { apply_builtin_shaders(h, &dir, &shaders)? };
                        player.redraw_after_switch(generation);
                    }
                    let deadline = Instant::now() + Duration::from_secs(120);
                    loop {
                        let ev = unsafe { &*mpv_wait_event(h, 0.05) };
                        if ev.event_id == MPV_EVENT_FILE_LOADED {
                            player.gate.arm(generation);
                        }
                        let mut gate = player.gate.lock();
                        if ev.event_id == MPV_EVENT_PLAYBACK_RESTART {
                            gate.restarted = true;
                        }
                        if player.gate.release(&mut gate, tag) {
                            break;
                        }
                        if ev.event_id == MPV_EVENT_END_FILE || Instant::now() > deadline {
                            return Err(format!("no presentation at stage {stage}").into());
                        }
                    }
                    let pos = unsafe { get_property_str(h, "time-pos") }.ok_or("no clock")?;
                    if pos.parse::<f64>()? > 0.1 {
                        return Err(format!("advanced while paused: {pos}").into());
                    }
                }
                Ok(())
            })();
            drop(sizes);
            let _ = notify.try_send(());
            result.unwrap();
        });
    }
}
