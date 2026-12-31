import { t } from "nsh/i18n";
import { expect, open, test } from "nsh/test";

const NVIDIA_DML_READY_CAPS = JSON.stringify({
  mpvVapourSynthSupported: true,
  gpuVendor: "nvidia",
  gpuName: "NVIDIA GeForce RTX 4060",
  gpuFingerprint: "nvidia-rtx-4060",
  runtimeVersion: "2026.01",
  recommendedBackend: "vstrt",
  activeBackend: "vsort-dml",
  runtimeInstalled: true,
  installedBackends: ["vsort-dml"],
  liteModelInstalled: true,
  highModelInstalled: false,
  packReady: true,
  requiresCache: false,
  cacheDir: "",
  cachedEngines: 0,
  packsDir: "C:\\Users\\test\\AppData\\Local\\Nexus\\ai-packs",
});

async function openRifeSettings(packStatusJson: string, vulkanPlatform?: "linux" | "windows") {
  const app = await open("../../../../App.tsx", {
    width: 1280,
    height: 800,
    platform: vulkanPlatform ?? "windows",
    modules: {
      "nexus-mpv": {
        "MpvInfo.probeRifeCapabilities": vulkanPlatform ? JSON.stringify({
          mpvVapourSynthSupported: true,
          activeBackend: "vsncnn",
          installedBackends: ["vsncnn"],
          runtimeInstalled: true,
          liteModelInstalled: true,
          highModelInstalled: true,
          packReady: true,
        }) : NVIDIA_DML_READY_CAPS,
        "MpvInfo.runAiSelfTest": JSON.stringify({ ok: true, backend: "vsncnn" }),
        "MpvInfo.getPrewarmStatus": JSON.stringify({
          state: "idle",
          backend: "",
          stage: "",
          elapsedSecs: 0,
          logs: [],
          error: "",
        }),
      },
      "nexus-native": {
        "AiPackManager.getStatus": packStatusJson,
      },
    },
  });

  await app.press(
    app.texts().includes(t("source.choose")) ? t("common.settings") : t("common.appSettings"),
  );
  await app.press(t("settings.catPlayback"));
  await app.press(t("settings.navRife"));
  await app.waitFor(t("rife.probe"));
  return app;
}

test("shows download progress and cancel button when upgrading to TensorRT after base pack is ready", async () => {
  const app = await openRifeSettings(
    JSON.stringify({
      state: "downloading",
      progress: 0.42,
      downloadedBytes: 420 * 1024 * 1024,
      totalBytes: 1000 * 1024 * 1024,
      currentPack: "backend-vstrt",
      error: "",
      diskUsageBytes: 200 * 1024 * 1024,
      cacheUsageBytes: 0,
    }),
  );

  const expectedProgress = t("rife.packInstallingDetail", {
    pack: "backend-vstrt",
    percent: 42,
    downloaded: "420 MB",
    total: "1000 MB",
  });

  expect(app.texts()).toContain(expectedProgress);
  expect(app.texts()).toContain(t("rife.packCancel"));
  expect(app.texts()).not.toContain(t("rife.upgradeTrtAction"));
});

test("shows install error while keeping TensorRT upgrade retry available when base pack is ready", async () => {
  const app = await openRifeSettings(
    JSON.stringify({
      state: "error",
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      currentPack: "backend-vstrt",
      error: "network timeout",
      diskUsageBytes: 200 * 1024 * 1024,
      cacheUsageBytes: 0,
    }),
  );

  expect(app.texts()).toContain(t("rife.packInstallFailed", { detail: "network timeout" }));
  expect(app.texts()).toContain(t("rife.upgradeTrtAction"));
  expect(app.texts()).not.toContain(t("rife.packInstallAction"));
});

for (const platform of ["linux", "windows"] as const) {
  test(`one click enables managed Vulkan interpolation after the isolated self-test on ${platform}`, async () => {
    const app = await openRifeSettings(JSON.stringify({ state: "ready" }), platform);
    await app.press(t("rife.tierAi"));
    await app.waitFor(t("rife.tierAiDesc"));
    expect(app.texts()).not.toContain(t("rife.precacheAction"));
  });
}
