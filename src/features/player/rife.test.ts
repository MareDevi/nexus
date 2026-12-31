import { expect, test } from "nsh/test";
import {
  applyTaskRifeDowngrade,
  backendRequiresCache,
  classifyRifeOutput,
  confirmTaskRifeApplied,
  DEFAULT_RIFE_PREFS,
  FrameDropWatchdog,
  hydrateRifePreferences,
  isRifePackReady,
  parsePackInstallStatus,
  parseRifeCapabilities,
  registerRifePersistHook,
  resetTaskRifeState,
  resolveDesiredTaskRifeTier,
  rifeAutoInterveneDismissed,
  rifeBackendUnavailable,
  rifeEffectiveTier,
  rifeModelId,
  rifePrefs,
  rifeTaskOverride,
  shouldWarnRifeHeavyShader,
  snapshotRifePreferences,
  undoTaskRifeDowngrade,
  updateRifePrefs,
} from "./rife";

test("parseRifeCapabilities validates GPU, vs-mlrt backend, pack, and cache state", () => {
  const caps = parseRifeCapabilities(
    JSON.stringify({
      mpvVapourSynthSupported: true,
      gpuVendor: "nvidia",
      recommendedBackend: "vstrt",
      activeBackend: "vstrt",
      runtimeInstalled: true,
      installedBackends: ["vstrt", "vsncnn"],
      liteModelInstalled: true,
      highModelInstalled: false,
      packReady: true,
      requiresCache: true,
      cacheDir: "/home/user/.local/share/nexus/ai-packs/cache/vstrt",
      cachedEngines: 2,
      packsDir: "/home/user/.local/share/nexus/ai-packs",
    }),
  );
  expect(caps.mpvVapourSynthSupported).toBe(true);
  expect(caps.gpuVendor).toBe("nvidia");
  expect(caps.activeBackend).toBe("vstrt");
  expect(caps.packReady).toBe(true);
  expect(isRifePackReady(DEFAULT_RIFE_PREFS, caps)).toBe(true);
  expect(isRifePackReady({ ...DEFAULT_RIFE_PREFS, quality: "high" }, caps)).toBe(false);
  expect(isRifePackReady({ ...DEFAULT_RIFE_PREFS, backend: "vsov" }, caps)).toBe(false);
  expect(isRifePackReady(DEFAULT_RIFE_PREFS, { ...caps, runtimeInstalled: false })).toBe(false);
  expect(caps.requiresCache).toBe(true);
  expect(caps.cachedEngines).toBe(2);

  const invalid = parseRifeCapabilities("{broken");
  expect(invalid.mpvVapourSynthSupported).toBe(false);
  expect(invalid.packReady).toBe(false);
  expect(invalid.activeBackend).toBe("vsncnn");
});

test("RIFE output confirmation rejects jitter and distinguishes bypass from startup", () => {
  const sample = { height: 1080, sourceFps: 24 };
  expect(classifyRifeOutput(DEFAULT_RIFE_PREFS, sample)).toBe("pending");
  expect(classifyRifeOutput(DEFAULT_RIFE_PREFS, { ...sample, outputFps: 24.1 })).toBe("unfiltered");
  expect(classifyRifeOutput(DEFAULT_RIFE_PREFS, { ...sample, outputFps: 47.99 })).toBe("active");
  expect(classifyRifeOutput(DEFAULT_RIFE_PREFS, { ...sample, height: 2160 })).toBe("bypass");
  const target = { ...DEFAULT_RIFE_PREFS, mode: "60fps" as const };
  expect(classifyRifeOutput(target, { ...sample, sourceFps: 50, outputFps: 60 })).toBe("active");
  expect(classifyRifeOutput(target, { ...sample, sourceFps: 60 })).toBe("bypass");
});

test("backendRequiresCache flags only managed TensorRT cache", () => {
  expect(backendRequiresCache("vstrt")).toBe(true);
  expect(backendRequiresCache("vsov")).toBe(false);
  expect(backendRequiresCache("vsncnn")).toBe(false);
  expect(backendRequiresCache("vsort-dml")).toBe(false);
});

test("rifeModelId maps quality tiers to exact vs-mlrt model ids", () => {
  expect(rifeModelId("balanced")).toBe("rife-v4.22-lite");
  expect(rifeModelId("high")).toBe("rife-v4.26");
});

test("parsePackInstallStatus clamps progress and handles malformed payloads", () => {
  const st = parsePackInstallStatus(
    JSON.stringify({
      state: "downloading",
      progress: 1.4,
      downloadedBytes: 1024,
      totalBytes: 2048,
      currentPack: "backend-vstrt",
      diskUsageBytes: 4096,
      cacheUsageBytes: 512,
    }),
  );
  expect(st.state).toBe("downloading");
  expect(st.progress).toBe(1);
  expect(st.currentPack).toBe("backend-vstrt");
  expect(st.diskUsageBytes).toBe(4096);

  const fallback = parsePackInstallStatus("not-json");
  expect(fallback.state).toBe("idle");
  expect(fallback.progress).toBe(0);
});

test("shouldWarnRifeHeavyShader flags heavy neural shaders only in AI tier", () => {
  expect(shouldWarnRifeHeavyShader("off", ["ArtCNN_C4F32.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader("native-smooth", ["ArtCNN_C4F32.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader("ai", ["CfL_Prediction.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader("ai", ["ArtCNN_C4F32.glsl", "SSimDownscaler.glsl"])).toBe(true);
  expect(shouldWarnRifeHeavyShader("ai", ["FSRCNNX_x2_16-0-4-1.glsl"])).toBe(true);
});

test("FrameDropWatchdog ignores warmup and transient spikes, triggers after 5s sustained drops", () => {
  const wd = new FrameDropWatchdog();
  // Warmup window (0..3000ms) with heavy drops should not trigger
  expect(wd.observe({ nowMs: 0, droppedFrames: 0, fps: 48, paused: false, aiActive: true })).toBe(false);
  expect(wd.observe({ nowMs: 2500, droppedFrames: 50, fps: 48, paused: false, aiActive: true })).toBe(false);

  // 2 bad seconds then 1 clean second resets streak
  expect(wd.observe({ nowMs: 3600, droppedFrames: 65, fps: 48, paused: false, aiActive: true })).toBe(false);
  expect(wd.observe({ nowMs: 4600, droppedFrames: 80, fps: 48, paused: false, aiActive: true })).toBe(false);
  expect(wd.observe({ nowMs: 5600, droppedFrames: 81, fps: 48, paused: false, aiActive: true })).toBe(false);

  // 5 consecutive bad seconds (>15% of 48fps = >7.2 drops/sec) triggers on 5th
  let dropped = 81;
  let now = 5600;
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(wd.observe({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true })).toBe(false);
  }
  now += 1000;
  dropped += 12;
  expect(wd.observe({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true })).toBe(true);
  // Fires only once until reset
  now += 1000;
  dropped += 12;
  expect(wd.observe({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true })).toBe(false);
});

test("FrameDropWatchdog separates buffering/low cache from GPU drops and resets streak", () => {
  const wd = new FrameDropWatchdog();
  // Warmup with healthy cache
  expect(
    wd.evaluate({
      nowMs: 0,
      droppedFrames: 0,
      fps: 48,
      paused: false,
      aiActive: true,
      buffering: false,
      cacheDurationSeconds: 10,
    }),
  ).toBe("none");
  expect(
    wd.evaluate({
      nowMs: 3100,
      droppedFrames: 10,
      fps: 48,
      paused: false,
      aiActive: true,
      buffering: false,
      cacheDurationSeconds: 10,
    }),
  ).toBe("none");

  // 4 consecutive bad windows
  let now = 3100;
  let dropped = 10;
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(
      wd.evaluate({
        nowMs: now,
        droppedFrames: dropped,
        fps: 48,
        paused: false,
        aiActive: true,
        buffering: false,
        cacheDurationSeconds: 8,
      }),
    ).toBe("none");
  }

  // Buffering on the 5th window must pause prefetch and reset streak, NOT downgrade
  now += 1000;
  dropped += 15;
  expect(
    wd.evaluate({
      nowMs: now,
      droppedFrames: dropped,
      fps: 48,
      paused: false,
      aiActive: true,
      buffering: true,
      cacheDurationSeconds: 5,
    }),
  ).toBe("pause-prefetch");

  // Low cache (<2s) also pauses prefetch without downgrading
  now += 1000;
  dropped += 15;
  expect(
    wd.evaluate({
      nowMs: now,
      droppedFrames: dropped,
      fps: 48,
      paused: false,
      aiActive: true,
      buffering: false,
      cacheDurationSeconds: 1.5,
    }),
  ).toBe("pause-prefetch");

  // Because streak was reset, a single bad window after recovery must NOT immediately downgrade
  now += 1000;
  dropped += 15;
  expect(
    wd.evaluate({
      nowMs: now,
      droppedFrames: dropped,
      fps: 48,
      paused: false,
      aiActive: true,
      buffering: false,
      cacheDurationSeconds: 6,
    }),
  ).toBe("none");
});

test("FrameDropWatchdog interrupts streak on seek, route switch, pause, or counter regression", () => {
  const wd = new FrameDropWatchdog();
  expect(
    wd.evaluate({ nowMs: 0, droppedFrames: 0, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
  ).toBe("none");
  expect(
    wd.evaluate({ nowMs: 3100, droppedFrames: 20, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
  ).toBe("none");

  // Accumulate 4 bad windows
  let now = 3100;
  let dropped = 20;
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(
      wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
    ).toBe("none");
  }

  // Seeking/route-switching interrupts streak and re-establishes baseline
  now += 1000;
  dropped += 20;
  expect(
    wd.evaluate({
      nowMs: now,
      droppedFrames: dropped,
      fps: 48,
      paused: false,
      aiActive: true,
      cacheDurationSeconds: 8,
      seekingOrSwitching: true,
    }),
  ).toBe("none");

  // Accumulate 4 more bad windows, then pause interrupts streak
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(
      wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
    ).toBe("none");
  }
  now += 1000;
  dropped += 12;
  expect(
    wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: true, aiActive: true, cacheDurationSeconds: 8 }),
  ).toBe("none");

  // Accumulate 4 more bad windows, then dropped-frame counter regression interrupts streak
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(
      wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
    ).toBe("none");
  }
  now += 1000;
  dropped = 0; // counter reset after reload/route switch
  expect(
    wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
  ).toBe("none");

  // Now 5 full consecutive bad windows with sufficient cache finally triggers downgrade
  for (let i = 0; i < 4; i++) {
    now += 1000;
    dropped += 12;
    expect(
      wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
    ).toBe("none");
  }
  now += 1000;
  dropped += 12;
  expect(
    wd.evaluate({ nowMs: now, droppedFrames: dropped, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 8 }),
  ).toBe("downgrade");
});

test("Task-scoped RIFE downgrade preserves global prefs, requires confirmation, supports undo and task reset", () => {
  rifePrefs.set({ ...DEFAULT_RIFE_PREFS });
  resetTaskRifeState();
  try {
    updateRifePrefs({ tier: "ai" });
    expect(rifePrefs().tier).toBe("ai");
    expect(resolveDesiredTaskRifeTier()).toBe("ai");

    // Sustained drops with sufficient cache triggers downgrade
    const wd = new FrameDropWatchdog();
    wd.evaluate({ nowMs: 0, droppedFrames: 0, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 10 });
    wd.evaluate({ nowMs: 3100, droppedFrames: 0, fps: 48, paused: false, aiActive: true, cacheDurationSeconds: 10 });
    let verdict = "none";
    for (let i = 1; i <= 5; i++) {
      verdict = wd.evaluate({
        nowMs: 3100 + i * 1000,
        droppedFrames: i * 12,
        fps: 48,
        paused: false,
        aiActive: true,
        cacheDurationSeconds: 10,
      });
    }
    expect(verdict).toBe("downgrade");

    // Apply task override: global preference MUST NOT be mutated, applied starts false
    const override = applyTaskRifeDowngrade("sustained-frame-drops");
    expect(override.tier).toBe("native-smooth");
    expect(override.applied).toBe(false);
    expect(rifePrefs().tier).toBe("ai");
    expect(rifeTaskOverride()?.applied).toBe(false);
    expect(resolveDesiredTaskRifeTier()).toBe("native-smooth");

    // Only confirmation feedback marks applied = true and updates effective tier
    confirmTaskRifeApplied("native-smooth");
    expect(rifeTaskOverride()?.applied).toBe(true);
    expect(rifeEffectiveTier()).toBe("native-smooth");
    expect(rifePrefs().tier).toBe("ai");

    // Undo clears override, restores user preference tier, and dismisses auto-intervention for this task
    const restored = undoTaskRifeDowngrade();
    expect(restored).toBe("ai");
    expect(rifeTaskOverride()).toBeNull();
    expect(rifeAutoInterveneDismissed()).toBe(true);
    expect(resolveDesiredTaskRifeTier()).toBe("ai");

    // Subsequent sustained drops in the same task return "none" when dismissedForTask is true
    const wdAfterUndo = new FrameDropWatchdog();
    for (let i = 0; i <= 8; i++) {
      expect(
        wdAfterUndo.evaluate({
          nowMs: i * 1000,
          droppedFrames: i * 20,
          fps: 48,
          paused: false,
          aiActive: true,
          cacheDurationSeconds: 10,
          dismissedForTask: rifeAutoInterveneDismissed(),
        }),
      ).toBe("none");
    }

    // Backend unavailable forces fallback without mutating user prefs
    rifeBackendUnavailable.set("vapoursynth missing");
    expect(resolveDesiredTaskRifeTier()).toBe("native-smooth");
    expect(rifePrefs().tier).toBe("ai");

    // Episode / task switch resets task override, dismissal, and backend unavailable state
    resetTaskRifeState();
    expect(rifeTaskOverride()).toBeNull();
    expect(rifeAutoInterveneDismissed()).toBe(false);
    expect(rifeBackendUnavailable()).toBeNull();
    expect(resolveDesiredTaskRifeTier()).toBe("ai");
  } finally {
    resetTaskRifeState();
    rifePrefs.set({ ...DEFAULT_RIFE_PREFS });
  }
});

test("rife preferences hydrate, snapshot, and trigger persist hook on update", () => {
  const prev = snapshotRifePreferences();
  let persistCalls = 0;
  registerRifePersistHook(() => {
    persistCalls += 1;
  });
  try {
    hydrateRifePreferences({
      tier: "native-smooth",
      mode: "60fps",
      quality: "high",
      backend: "vstrt",
      bypassAbove1080p: false,
    });
    expect(rifePrefs().tier).toBe("native-smooth");
    expect(rifePrefs().mode).toBe("60fps");
    expect(rifePrefs().quality).toBe("high");
    expect(rifePrefs().backend).toBe("vstrt");
    expect(rifePrefs().bypassAbove1080p).toBe(false);

    updateRifePrefs({ tier: "ai" });
    expect(persistCalls).toBe(1);
    expect(snapshotRifePreferences().tier).toBe("ai");
  } finally {
    registerRifePersistHook(null);
    hydrateRifePreferences(prev);
  }
});
