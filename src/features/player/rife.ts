import { signal } from "nsh";
import { t, type TranslationKey } from "nsh/i18n";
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
  gpuName?: string;
  gpuFingerprint?: string;
  runtimeVersion?: string;
  recommendedBackend: ResolvedBackend;
  activeBackend: ResolvedBackend;
  directMlSupported?: boolean;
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
  stageId: string;
  elapsedSecs: number;
  logs: string[];
  error: string;
}

const DEFAULT_PREWARM_STATUS: PrewarmStatus = {
  state: "idle",
  backend: "",
  stage: "",
  stageId: "",
  elapsedSecs: 0,
  logs: [],
  error: "",
};

const PREWARM_STAGE_LABEL_KEYS: Record<string, TranslationKey> = {
  idle: "rife.prewarmStageIdle",
  starting: "rife.prewarmStageStarting",
  compilingTensorrt: "rife.prewarmStageCompilingTensorrt",
  compilingOpenvino: "rife.prewarmStageCompilingOpenvino",
  done: "rife.prewarmStageDone",
  failed: "rife.prewarmStageFailed",
};

export function prewarmStageLabel(status: Pick<PrewarmStatus, "stage" | "stageId">): string {
  const key = status.stageId ? PREWARM_STAGE_LABEL_KEYS[status.stageId] : undefined;
  return key ? t(key) : status.stage;
}

export type TaskRifeOverrideReason = "sustained-frame-drops" | "backend-unavailable";

export interface TaskRifeOverride {
  tier: InterpolationTier;
  reason: TaskRifeOverrideReason;
  applied: boolean;
  dismissedForTask: boolean;
}

export const rifePrefs = signal<RifePreferences>({ ...DEFAULT_RIFE_PREFS });
export const rifeCapabilities = signal<RifeCapabilities | null>(null);
export const packInstallStatus = signal<PackInstallStatus>({ ...DEFAULT_PACK_STATUS });
export const prewarmStatus = signal<PrewarmStatus>({ ...DEFAULT_PREWARM_STATUS });
export const rifePrewarming = signal<boolean>(false);

export const rifeTaskOverride = signal<TaskRifeOverride | null>(null);
export const rifeEffectiveTier = signal<InterpolationTier>("off");
export const rifeBackendUnavailable = signal<string | null>(null);
export const rifeAutoInterveneDismissed = signal<boolean>(false);

let rifePersistHook: (() => void) | null = null;

export function registerRifePersistHook(hook: (() => void) | null): void {
  rifePersistHook = hook;
}

export function snapshotRifePreferences(): RifePreferences {
  return { ...rifePrefs() };
}

export function hydrateRifePreferences(saved?: Partial<RifePreferences> | null): void {
  if (!saved || typeof saved !== "object") {
    rifePrefs.set({ ...DEFAULT_RIFE_PREFS });
    return;
  }
  const tier: InterpolationTier =
    saved.tier === "off" || saved.tier === "native-smooth" || saved.tier === "ai"
      ? saved.tier
      : DEFAULT_RIFE_PREFS.tier;
  const mode: RifeMode =
    saved.mode === "2x" || saved.mode === "60fps" ? saved.mode : DEFAULT_RIFE_PREFS.mode;
  const quality: QualityTier =
    saved.quality === "balanced" || saved.quality === "high"
      ? saved.quality
      : DEFAULT_RIFE_PREFS.quality;
  const backend: InferenceBackend =
    saved.backend === "auto" ||
    saved.backend === "vstrt" ||
    saved.backend === "vsncnn" ||
    saved.backend === "vsov" ||
    saved.backend === "vsort-dml"
      ? saved.backend
      : DEFAULT_RIFE_PREFS.backend;
  const sceneThreshold =
    typeof saved.sceneThreshold === "number" &&
    Number.isFinite(saved.sceneThreshold) &&
    saved.sceneThreshold > 0 &&
    saved.sceneThreshold <= 1
      ? saved.sceneThreshold
      : DEFAULT_RIFE_PREFS.sceneThreshold;
  const bypassAbove1080p =
    typeof saved.bypassAbove1080p === "boolean"
      ? saved.bypassAbove1080p
      : DEFAULT_RIFE_PREFS.bypassAbove1080p;
  const mirrorPrefix =
    typeof saved.mirrorPrefix === "string" ? saved.mirrorPrefix : DEFAULT_RIFE_PREFS.mirrorPrefix;

  rifePrefs.set({
    tier,
    mode,
    quality,
    backend,
    sceneThreshold,
    bypassAbove1080p,
    mirrorPrefix,
  });
}

export function updateRifePrefs(patch: Partial<RifePreferences>): void {
  const previous = rifePrefs();
  rifePrefs.set({ ...previous, ...patch });
  if (previous.backend !== rifePrefs().backend || previous.quality !== rifePrefs().quality) {
    rifeBackendUnavailable.set(null);
    prewarmStatus.set({ ...DEFAULT_PREWARM_STATUS });
    refreshRifeCapabilities();
  }
  rifePersistHook?.();
}

export function resolveDesiredTaskRifeTier(): InterpolationTier {
  const override = rifeTaskOverride();
  const desired = override ? override.tier : rifePrefs().tier;
  if (rifeBackendUnavailable() && desired === "ai") {
    return "native-smooth";
  }
  return desired;
}

export function applyTaskRifeDowngrade(
  reason: TaskRifeOverrideReason,
  targetTier: InterpolationTier = "native-smooth",
): TaskRifeOverride {
  const next: TaskRifeOverride = {
    tier: targetTier,
    reason,
    applied: false,
    dismissedForTask: rifeAutoInterveneDismissed(),
  };
  rifeTaskOverride.set(next);
  return next;
}

export function confirmTaskRifeApplied(actualTier: InterpolationTier): void {
  rifeEffectiveTier.set(actualTier);
  const current = rifeTaskOverride();
  if (current && !current.applied && current.tier === actualTier) {
    rifeTaskOverride.set({ ...current, applied: true });
  }
}

export function undoTaskRifeDowngrade(): InterpolationTier {
  rifeTaskOverride.set(null);
  rifeAutoInterveneDismissed.set(true);
  return resolveDesiredTaskRifeTier();
}

export function resetTaskRifeState(): void {
  rifeTaskOverride.set(null);
  rifeAutoInterveneDismissed.set(false);
  rifeBackendUnavailable.set(null);
  rifeEffectiveTier.set("off");
}

export function classifyRifeOutput(
  prefs: Pick<RifePreferences, "mode" | "bypassAbove1080p">,
  sample: { height: number; sourceFps?: number; outputFps?: number | null },
): "bypass" | "pending" | "active" | "unfiltered" {
  const { height, sourceFps, outputFps } = sample;
  if (prefs.bypassAbove1080p && height > 1088) return "bypass";
  if (!sourceFps || sourceFps <= 0) return "pending";
  if (prefs.mode === "60fps" && sourceFps >= 60) return "bypass";
  if (!outputFps || outputFps <= 0) return "pending";
  // A small fluctuation in estimated-vf-fps alone is not evidence of interpolation.
  const target = prefs.mode === "60fps" ? 60 : sourceFps * 2;
  return outputFps >= (sourceFps + target) / 2 ? "active" : "unfiltered";
}

export function backendRequiresCache(backend: ResolvedBackend): boolean {
  return backend === "vstrt";
}

export function effectiveBackend(
  prefs: Pick<RifePreferences, "backend">,
  caps: Pick<RifeCapabilities, "activeBackend"> | null,
): ResolvedBackend {
  if (prefs.backend !== "auto") return prefs.backend;
  return caps?.activeBackend ?? "vsncnn";
}

export function rifeModelId(quality: QualityTier): string {
  return quality === "high" ? "rife-v4.26" : "rife-v4.22-lite";
}

export function isRifePackReady(prefs: RifePreferences, caps: RifeCapabilities): boolean {
  return caps.runtimeInstalled
    && caps.installedBackends.includes(effectiveBackend(prefs, caps))
    && (prefs.quality === "high" ? caps.highModelInstalled : caps.liteModelInstalled);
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
      gpuName: typeof obj.gpuName === "string" ? obj.gpuName : "",
      gpuFingerprint: typeof obj.gpuFingerprint === "string" ? obj.gpuFingerprint : "",
      runtimeVersion: typeof obj.runtimeVersion === "string" ? obj.runtimeVersion : "",
      recommendedBackend: asResolvedBackend(obj.recommendedBackend),
      activeBackend: active,
      directMlSupported: obj.directMlSupported !== false,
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
    const caps = parseRifeCapabilities(MpvInfo.probeRifeCapabilities(JSON.stringify(rifePrefs())));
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

export const rifeSelfTesting = signal(false);
export const rifeSelfTestResult = signal<AiSelfTestResult | null>(null);

export async function enablePreparedAi(): Promise<void> {
  const prefs = rifePrefs();
  const caps = refreshRifeCapabilities();
  if (!isRifePackReady(prefs, caps) || rifeSelfTesting() || rifePrewarming()) return;
  const backend = effectiveBackend(prefs, caps);
  rifeSelfTestResult.set(null);
  if (backendRequiresCache(backend) && caps.cachedEngines === 0) {
    if (!(await prewarmRifeEngine()).ok) return;
  } else if (backend === "vsncnn" || backend === "vsov") {
    rifeSelfTesting.set(true);
    try {
      const result = await runAiSelfTest();
      if (rifePrefs() !== prefs) return;
      rifeSelfTestResult.set(result);
      if (!result.ok || result.backend !== backend) return;
    } finally {
      rifeSelfTesting.set(false);
    }
  }
  // A later click (including reselecting Off) cancels pending activation.
  if (rifePrefs() === prefs) {
    rifeBackendUnavailable.set(null);
    updateRifePrefs({ tier: "ai" });
  }
}

export function startAiPackInstall(
  enableAfterInstall = false,
  backendOverride?: ResolvedBackend,
): { ok: boolean; detail: string } {
  const prefs = rifePrefs();
  const caps = rifeCapabilities() ?? refreshRifeCapabilities();
  const backend = backendOverride ?? effectiveBackend(prefs, caps);
  if (backend === "vsort-dml" && caps.directMlSupported === false) {
    return { ok: false, detail: "DirectML requires Windows" };
  }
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
    if (parsed.ok) {
      // Continue even when the user navigates away from settings during download.
      const timer = setInterval(() => {
        const { state } = refreshPackInstallStatus();
        if (state === "downloading" || state === "verifying" || state === "extracting") return;
        clearInterval(timer);
        if (state !== "ready") return;
        if (enableAfterInstall && rifePrefs() === prefs) void enablePreparedAi();
        else refreshRifeCapabilities();
      }, 500);
    }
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
      stageId: typeof obj.stageId === "string" ? obj.stageId : "",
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

export type FrameDropWatchdogAction = "none" | "pause-prefetch" | "downgrade";

export interface FrameDropWatchdogSample {
  nowMs: number;
  droppedFrames: number;
  fps: number;
  paused: boolean;
  aiActive: boolean;
  buffering?: boolean;
  cacheDurationSeconds?: number;
  seekingOrSwitching?: boolean;
  dismissedForTask?: boolean;
}

/**
 * Sliding-window playback frame-drop watchdog for AI interpolation.
 *
 * Separates network-supply starvation (buffering / low cache < 2s) from local GPU
 * frame drops, ignores transient seek/route-switch/pause/regression windows, and
 * only signals a task-scoped downgrade after sustained drops past warmup.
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

  evaluate(sample: FrameDropWatchdogSample): FrameDropWatchdogAction {
    if (sample.dismissedForTask) {
      return "none";
    }

    const lowCache =
      typeof sample.cacheDurationSeconds === "number" &&
      Number.isFinite(sample.cacheDurationSeconds) &&
      sample.cacheDurationSeconds < 2;

    if (sample.buffering || lowCache) {
      if (!sample.aiActive) {
        this.reset();
      } else {
        this.badStreak = 0;
        this.lastSampleAtMs = sample.nowMs;
        this.lastDroppedCount = sample.droppedFrames;
      }
      return "pause-prefetch";
    }

    if (!sample.aiActive) {
      this.reset();
      return "none";
    }

    if (this.triggered) {
      return "none";
    }

    if (this.startedAtMs === null) {
      if (sample.seekingOrSwitching || sample.paused) {
        return "none";
      }
      this.startedAtMs = sample.nowMs;
      this.lastSampleAtMs = sample.nowMs;
      this.lastDroppedCount = sample.droppedFrames;
      return "none";
    }

    if (
      sample.seekingOrSwitching ||
      sample.paused ||
      sample.droppedFrames < this.lastDroppedCount
    ) {
      this.badStreak = 0;
      this.lastSampleAtMs = sample.nowMs;
      this.lastDroppedCount = sample.droppedFrames;
      return "none";
    }

    if (sample.nowMs - this.startedAtMs < this.warmupMs) {
      this.lastSampleAtMs = sample.nowMs;
      this.lastDroppedCount = sample.droppedFrames;
      return "none";
    }

    const elapsedMs = sample.nowMs - (this.lastSampleAtMs ?? sample.nowMs);
    if (elapsedMs < 900) {
      return "none";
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
        return "downgrade";
      }
    } else {
      this.badStreak = 0;
    }
    return "none";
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
    return this.evaluate(sample) === "downgrade";
  }
}

export interface AiSelfTestResult {
  ok: boolean;
  backend: string;
  gpuFingerprint: string;
  steps: string[];
  errorCode: string;
  userMessage: string;
  rawDetail: string;
  elapsedMs: number;
}

export async function runAiSelfTest(timeoutSecs?: number): Promise<AiSelfTestResult> {
  try {
    const fn = (MpvInfo as unknown as { runAiSelfTest?: (args: string) => Promise<string> })
      .runAiSelfTest;
    if (typeof fn !== "function") {
      return {
        ok: false,
        backend: "",
        gpuFingerprint: "",
        steps: [],
        errorCode: "unsupported",
        userMessage: "当前原生模块尚未启用隔离自检接口。",
        rawDetail: "MpvInfo.runAiSelfTest unavailable",
        elapsedMs: 0,
      };
    }
    const raw = await fn(JSON.stringify({ ...rifePrefs(), timeoutSecs }));
    const obj = JSON.parse(raw) as Partial<AiSelfTestResult>;
    return {
      ok: Boolean(obj.ok),
      backend: typeof obj.backend === "string" ? obj.backend : "",
      gpuFingerprint: typeof obj.gpuFingerprint === "string" ? obj.gpuFingerprint : "",
      steps: Array.isArray(obj.steps) ? obj.steps.filter((s): s is string => typeof s === "string") : [],
      errorCode: typeof obj.errorCode === "string" ? obj.errorCode : "",
      userMessage: typeof obj.userMessage === "string" ? obj.userMessage : "",
      rawDetail: typeof obj.rawDetail === "string" ? obj.rawDetail : "",
      elapsedMs: typeof obj.elapsedMs === "number" ? obj.elapsedMs : 0,
    };
  } catch (err) {
    return {
      ok: false,
      backend: "",
      gpuFingerprint: "",
      steps: [],
      errorCode: "self_test_failed",
      userMessage: "AI 补帧自检调用失败，请查看诊断日志。",
      rawDetail: String(err),
      elapsedMs: 0,
    };
  }
}

export function rollbackAiPackComponent(
  kind: "runtime" | "backend" | "model",
  name = "",
): { ok: boolean; activeVersion: string; detail: string } {
  try {
    const fn = (
      AiPackManager as unknown as { rollbackComponent?: (k: string, n: string) => string }
    ).rollbackComponent;
    if (typeof fn !== "function") {
      return { ok: false, activeVersion: "", detail: "rollbackComponent unavailable" };
    }
    const parsed = JSON.parse(fn(kind, name)) as {
      ok?: boolean;
      activeVersion?: string;
      detail?: string;
    };
    if (parsed.ok) refreshRifeCapabilities();
    return {
      ok: Boolean(parsed.ok),
      activeVersion: typeof parsed.activeVersion === "string" ? parsed.activeVersion : "",
      detail: typeof parsed.detail === "string" ? parsed.detail : "",
    };
  } catch (err) {
    return { ok: false, activeVersion: "", detail: String(err) };
  }
}
