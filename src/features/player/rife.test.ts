import { expect, test } from "nsh/test";
import {
  FrameDropWatchdog,
  backendRequiresCache,
  parsePackInstallStatus,
  parseRifeCapabilities,
  shouldWarnRifeHeavyShader,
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
  expect(caps.requiresCache).toBe(true);
  expect(caps.cachedEngines).toBe(2);

  const invalid = parseRifeCapabilities("{broken");
  expect(invalid.mpvVapourSynthSupported).toBe(false);
  expect(invalid.packReady).toBe(false);
  expect(invalid.activeBackend).toBe("vsncnn");
});

test("backendRequiresCache flags TensorRT and OpenVINO only", () => {
  expect(backendRequiresCache("vstrt")).toBe(true);
  expect(backendRequiresCache("vsov")).toBe(true);
  expect(backendRequiresCache("vsncnn")).toBe(false);
  expect(backendRequiresCache("vsort-dml")).toBe(false);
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
