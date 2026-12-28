import { signal } from "nsh";
import { MpvInfo } from "nexus-mpv";
import { AiPackManager } from "nexus-native";
import { logger } from "../../lib/logger";

export type InterpolationTier = "off" | "native-smooth" | "ai";
export type RifeMode = "2x" | "60fps";
export type QualityTier = "balanced" | "high";
export type InferenceBackend = "auto" | "vstrt" | "vsncnn" | "vsov" | "vsort-dml";
export type ResolvedBackend = "vstrt" | "vsncnn" | "vsov" | "vsort-dml";
export type GpuVendor = "nvidia" | "amd" | "intel" | "unknown";

export interface RifePreferences {
  tier: InterpolationTier;
  mode: RifeMode;
  quality: QualityTier;
  backend: InferenceBackend;
  sceneThreshold: number;
  bypassAbove1080p: boolean;
  mirrorPrefix: string;
}

export interface RifeCapabilities {
  mpvVapourSynthSupported: boolean;
  gpuVendor: GpuVendor;
  recommendedBackend: ResolvedBackend;
  activeBackend: ResolvedBackend;
  runtimeInstalled: boolean;
  installedBackends: ResolvedBackend[];
  liteModelInstalled: boolean;
  highModelInstalled: boolean;
  packReady: boolean;
  requiresCache: boolean;
  cacheDir: string;
  cachedEngines: number;
  packsDir: string;
}

export type PackInstallPhase =
  | "idle"
  | "downloading"
  | "verifying"
  | "extracting"
  | "ready"
  | "error";

export interface PackInstallStatus {
  state: PackInstallPhase;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  currentPack: string;
  error: string;
  diskUsageBytes: number;
  cacheUsageBytes: number;
}

export const DEFAULT_RIFE_PREFS: RifePreferences = {
  tier: "off",
  mode: "2x",
  quality: "balanced",
  backend: "auto",
  sceneThreshold: 0.15,
  bypassAbove1080p: true,
  mirrorPrefix: "",
};

const DEFAULT_PACK_STATUS: PackInstallStatus = {
  state: "idle",
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  currentPack: "",
  error: "",
  diskUsageBytes: 0,
  cacheUsageBytes: 0,
};

export type PrewarmPhase = "idle" | "running" | "done" | "error";

export interface PrewarmStatus {
  state: PrewarmPhase;
  backend: string;
  stage: string;
  elapsedSecs: number;
  logs: string[];
  error: string;
}

const DEFAULT_PREWARM_STATUS: PrewarmStatus = {
  state: "idle",
  backend: "",
  stage: "",
  elapsedSecs: 0,
  logs: [],
  error: "",
};

export const rifePrefs = signal<RifePreferences>({ ...DEFAULT_RIFE_PREFS });
export const rifeCapabilities = signal<RifeCapabilities | null>(null);
export const packInstallStatus = signal<PackInstallStatus>({ ...DEFAULT_PACK_STATUS });
export const prewarmStatus = signal<PrewarmStatus>({ ...DEFAULT_PREWARM_STATUS });
export const rifePrewarming = signal<boolean>(false);

export function updateRifePrefs(patch: Partial<RifePreferences>): void {
  rifePrefs.set({ ...rifePrefs(), ...patch });
}

export function backendRequiresCache(backend: ResolvedBackend): boolean {
  return backend === "vstrt" || backend === "vsov";
}

export function effectiveBackend(
  prefs: Pick<RifePreferences, "backend">,
  caps: Pick<RifeCapabilities, "activeBackend"> | null,
): ResolvedBackend {
  if (prefs.backend !== "auto") return prefs.backend;
  return caps?.activeBackend ?? "vsncnn";
}

function asResolvedBackend(raw: unknown): ResolvedBackend {
  if (raw === "vstrt" || raw === "vsncnn" || raw === "vsov" || raw === "vsort-dml") {
    return raw;
  }
  return "vsncnn";
}

function asGpuVendor(raw: unknown): GpuVendor {
  if (raw === "nvidia" || raw === "amd" || raw === "intel") return raw;
  return "unknown";
}

export function parseRifeCapabilities(rawJson: string): RifeCapabilities {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    const active = asResolvedBackend(obj.activeBackend);
    const installedBackends = Array.isArray(obj.installedBackends)
      ? obj.installedBackends
          .filter(
            (b): b is ResolvedBackend =>
              b === "vstrt" || b === "vsncnn" || b === "vsov" || b === "vsort-dml",
          )
      : [];
    return {
      mpvVapourSynthSupported: Boolean(obj.mpvVapourSynthSupported),
      gpuVendor: asGpuVendor(obj.gpuVendor),
      recommendedBackend: asResolvedBackend(obj.recommendedBackend),
      activeBackend: active,
      runtimeInstalled: Boolean(obj.runtimeInstalled),
      installedBackends,
      liteModelInstalled: Boolean(obj.liteModelInstalled),
      highModelInstalled: Boolean(obj.highModelInstalled),
      packReady: Boolean(obj.packReady),
      requiresCache:
        typeof obj.requiresCache === "boolean"
          ? obj.requiresCache
          : backendRequiresCache(active),
      cacheDir: typeof obj.cacheDir === "string" ? obj.cacheDir : "",
      cachedEngines:
        typeof obj.cachedEngines === "number" && Number.isFinite(obj.cachedEngines)
          ? Math.max(0, Math.floor(obj.cachedEngines))
          : 0,
      packsDir: typeof obj.packsDir === "string" ? obj.packsDir : "",
    };
  } catch {
    return {
      mpvVapourSynthSupported: false,
      gpuVendor: "unknown",
      recommendedBackend: "vsncnn",
      activeBackend: "vsncnn",
      runtimeInstalled: false,
      installedBackends: [],
      liteModelInstalled: false,
      highModelInstalled: false,
      packReady: false,
      requiresCache: false,
      cacheDir: "",
      cachedEngines: 0,
      packsDir: "",
    };
  }
}

export function parsePackInstallStatus(rawJson: string): PackInstallStatus {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    const state =
      obj.state === "downloading" ||
      obj.state === "verifying" ||
      obj.state === "extracting" ||
      obj.state === "ready" ||
      obj.state === "error"
        ? obj.state
        : "idle";
    return {
      state,
      progress:
        typeof obj.progress === "number" && Number.isFinite(obj.progress)
          ? Math.min(1, Math.max(0, obj.progress))
          : 0,
      downloadedBytes:
        typeof obj.downloadedBytes === "number" && Number.isFinite(obj.downloadedBytes)
          ? Math.max(0, Math.floor(obj.downloadedBytes))
          : 0,
      totalBytes:
        typeof obj.totalBytes === "number" && Number.isFinite(obj.totalBytes)
          ? Math.max(0, Math.floor(obj.totalBytes))
          : 0,
      currentPack: typeof obj.currentPack === "string" ? obj.currentPack : "",
      error: typeof obj.error === "string" ? obj.error : "",
      diskUsageBytes:
        typeof obj.diskUsageBytes === "number" && Number.isFinite(obj.diskUsageBytes)
          ? Math.max(0, Math.floor(obj.diskUsageBytes))
          : 0,
      cacheUsageBytes:
        typeof obj.cacheUsageBytes === "number" && Number.isFinite(obj.cacheUsageBytes)
          ? Math.max(0, Math.floor(obj.cacheUsageBytes))
          : 0,
    };
  } catch {
    return { ...DEFAULT_PACK_STATUS };
  }
}

export function refreshRifeCapabilities(): RifeCapabilities {
  try {
    const caps = parseRifeCapabilities(MpvInfo.probeRifeCapabilities());
    rifeCapabilities.set(caps);
    return caps;
  } catch (err) {
    logger.warn("rife", "探测补帧环境能力失败", {
      code: "rife.probe_failed",
      err,
    });
    const fallback = parseRifeCapabilities("");
    rifeCapabilities.set(fallback);
    return fallback;
  }
}

export function refreshPackInstallStatus(): PackInstallStatus {
  try {
    const status = parsePackInstallStatus(AiPackManager.getStatus());
    packInstallStatus.set(status);
    return status;
  } catch {
    return packInstallStatus();
  }
}

export function startAiPackInstall(): { ok: boolean; detail: string } {
  const prefs = rifePrefs();
  const caps = rifeCapabilities() ?? refreshRifeCapabilities();
  const backend = effectiveBackend(prefs, caps);
  try {
    const raw = AiPackManager.installPacks(
      JSON.stringify({
        backend,
        includeHighModel: prefs.quality === "high",
        mirrorPrefix: prefs.mirrorPrefix.trim(),
      }),
    );
    const parsed = JSON.parse(raw) as { ok?: boolean; detail?: string };
    refreshPackInstallStatus();
    return {
      ok: Boolean(parsed.ok),
      detail: typeof parsed.detail === "string" ? parsed.detail : "",
    };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function cancelAiPackInstall(): void {
  try {
    AiPackManager.cancelInstall();
    refreshPackInstallStatus();
  } catch {
    // ignore
  }
}

export function clearAiEngineCache(backend = "all"): { ok: boolean; freedBytes: number } {
  try {
    const raw = AiPackManager.clearEngineCache(backend);
    const parsed = JSON.parse(raw) as { ok?: boolean; freedBytes?: number };
    refreshRifeCapabilities();
    refreshPackInstallStatus();
    return {
      ok: Boolean(parsed.ok),
      freedBytes: typeof parsed.freedBytes === "number" ? parsed.freedBytes : 0,
    };
  } catch {
    return { ok: false, freedBytes: 0 };
  }
}

export function uninstallAiPacks(): { ok: boolean; freedBytes: number } {
  try {
    const raw = AiPackManager.uninstallPacks();
    const parsed = JSON.parse(raw) as { ok?: boolean; freedBytes?: number };
    if (rifePrefs().tier === "ai") {
      updateRifePrefs({ tier: "native-smooth" });
    }
    refreshRifeCapabilities();
    refreshPackInstallStatus();
    return {
      ok: Boolean(parsed.ok),
      freedBytes: typeof parsed.freedBytes === "number" ? parsed.freedBytes : 0,
    };
  } catch {
    return { ok: false, freedBytes: 0 };
  }
}

export interface RifePrewarmResult {
  ok: boolean;
  cachedEngines: number;
  detail: string;
}

export function parsePrewarmStatus(rawJson: string): PrewarmStatus {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    const state =
      obj.state === "running" || obj.state === "done" || obj.state === "error"
        ? obj.state
        : "idle";
    return {
      state,
      backend: typeof obj.backend === "string" ? obj.backend : "",
      stage: typeof obj.stage === "string" ? obj.stage : "",
      elapsedSecs:
        typeof obj.elapsedSecs === "number" && Number.isFinite(obj.elapsedSecs)
          ? Math.max(0, Math.floor(obj.elapsedSecs))
          : 0,
      logs: Array.isArray(obj.logs)
        ? obj.logs.filter((l): l is string => typeof l === "string")
        : [],
      error: typeof obj.error === "string" ? obj.error : "",
    };
  } catch {
    return { ...DEFAULT_PREWARM_STATUS };
  }
}

export function refreshPrewarmStatus(): PrewarmStatus {
  try {
    const st = parsePrewarmStatus(MpvInfo.getPrewarmStatus());
    prewarmStatus.set(st);
    return st;
  } catch {
    return prewarmStatus();
  }
}

export async function prewarmRifeEngine(): Promise<RifePrewarmResult> {
  if (rifePrewarming()) {
    return { ok: false, cachedEngines: rifeCapabilities()?.cachedEngines ?? 0, detail: "busy" };
  }
  rifePrewarming.set(true);
  logger.info("rife", "开始构建 1080p AI 补帧加速缓存", {
    code: "rife.prewarm_start",
    context: { quality: rifePrefs().quality, backend: rifePrefs().backend },
  });
  try {
    const raw = await MpvInfo.prewarmRifeEngine(JSON.stringify(rifePrefs()));
    const parsed = JSON.parse(raw) as Partial<RifePrewarmResult>;
    refreshPrewarmStatus();
    refreshRifeCapabilities();
    refreshPackInstallStatus();
    const result = {
      ok: Boolean(parsed.ok),
      cachedEngines: typeof parsed.cachedEngines === "number" ? parsed.cachedEngines : 0,
      detail: typeof parsed.detail === "string" ? parsed.detail : "",
    };
    if (result.ok) {
      logger.info("rife", "AI 补帧加速缓存构建完成", {
        code: "rife.prewarm_done",
        context: { cachedEngines: result.cachedEngines },
      });
    } else {
      logger.error("rife", "AI 补帧加速缓存构建失败", {
        code: "rife.prewarm_failed",
        error: result.detail || "prewarm returned ok=false",
        context: { quality: rifePrefs().quality, backend: rifePrefs().backend },
      });
    }
    return result;
  } catch (err) {
    refreshPrewarmStatus();
    logger.error("rife", "AI 补帧预缓存异常", {
      code: "rife.prewarm_error",
      err,
      context: { quality: rifePrefs().quality, backend: rifePrefs().backend },
    });
    return {
      ok: false,
      cachedEngines: rifeCapabilities()?.cachedEngines ?? 0,
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    rifePrewarming.set(false);
  }
}

const HEAVY_SHADER_PATTERNS = [
  "ArtCNN_C4F32",
  "Anime4K_Upscale_CNN_x2_VL",
  "Anime4K_Upscale_CNN_x2_UL",
  "Anime4K_Restore_CNN_VL",
  "Anime4K_Restore_CNN_UL",
  "FSRCNNX",
];

/** Returns true when AI interpolation is combined with heavy neural shaders. */
export function shouldWarnRifeHeavyShader(
  tier: InterpolationTier,
  activeShaders: string[],
): boolean {
  if (tier !== "ai" || activeShaders.length === 0) return false;
  return activeShaders.some((s) =>
    HEAVY_SHADER_PATTERNS.some((pattern) => s.includes(pattern)),
  );
}

/**
 * Sliding-window playback frame-drop watchdog for AI interpolation.
 *
 * Skips the first `warmupMs` (3s) after activation, then samples every ~1s.
 * If dropped frame ratio exceeds `dropRatioThreshold` (15%) for `consecutiveSeconds` (5)
 * straight windows, signals an automatic downgrade to `native-smooth`.
 */
export class FrameDropWatchdog {
  private readonly warmupMs: number;
  private readonly dropRatioThreshold: number;
  private readonly consecutiveWindows: number;
  private startedAtMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private lastDroppedCount = 0;
  private badStreak = 0;
  private triggered = false;

  constructor(options?: {
    warmupMs?: number;
    dropRatioThreshold?: number;
    consecutiveWindows?: number;
  }) {
    this.warmupMs = options?.warmupMs ?? 3000;
    this.dropRatioThreshold = options?.dropRatioThreshold ?? 0.15;
    this.consecutiveWindows = options?.consecutiveWindows ?? 5;
  }

  reset(): void {
    this.startedAtMs = null;
    this.lastSampleAtMs = null;
    this.lastDroppedCount = 0;
    this.badStreak = 0;
    this.triggered = false;
  }

  /**
   * Feeds a playback stats sample. Returns true exactly once when sustained heavy
   * frame drops warrant downgrading AI interpolation to `native-smooth`.
   */
  observe(sample: {
    nowMs: number;
    droppedFrames: number;
    fps: number;
    paused: boolean;
    aiActive: boolean;
  }): boolean {
    if (!sample.aiActive || sample.paused || this.triggered) {
      if (!sample.aiActive) this.reset();
      return false;
    }

    if (this.startedAtMs === null) {
      this.startedAtMs = sample.nowMs;
      this.lastSampleAtMs = sample.nowMs;
      this.lastDroppedCount = sample.droppedFrames;
      return false;
    }

    if (sample.nowMs - this.startedAtMs < this.warmupMs) {
      this.lastSampleAtMs = sample.nowMs;
      this.lastDroppedCount = sample.droppedFrames;
      return false;
    }

    const elapsedMs = sample.nowMs - (this.lastSampleAtMs ?? sample.nowMs);
    if (elapsedMs < 900) {
      return false;
    }

    const deltaDrops = Math.max(0, sample.droppedFrames - this.lastDroppedCount);
    this.lastSampleAtMs = sample.nowMs;
    this.lastDroppedCount = sample.droppedFrames;

    const effectiveFps = sample.fps > 1 ? sample.fps : 24;
    const expectedFrames = Math.max(1, (effectiveFps * elapsedMs) / 1000);
    const dropRatio = deltaDrops / expectedFrames;

    if (dropRatio > this.dropRatioThreshold) {
      this.badStreak += 1;
      if (this.badStreak >= this.consecutiveWindows) {
        this.triggered = true;
        return true;
      }
    } else {
      this.badStreak = 0;
    }
    return false;
  }
}
