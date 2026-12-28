import { signal } from "nsh";
import { MpvInfo } from "nexus-mpv";
import { logger } from "../../lib/logger";

export type RifeMode = "2x" | "60fps";

export interface RifePreferences {
  enabled: boolean;
  mode: RifeMode;
  model: string;
  sceneThreshold: number;
  bypassAbove1080p: boolean;
  trt: boolean;
}

export interface RifeCapabilities {
  mpvVapourSynthSupported: boolean;
  vsrifeAvailable: boolean;
  trtAvailable: boolean;
  trtCacheDir: string;
  trtCachedEngines: number;
}

export const DEFAULT_RIFE_PREFS: RifePreferences = {
  enabled: false,
  mode: "2x",
  model: "4.6",
  sceneThreshold: 0.15,
  bypassAbove1080p: true,
  trt: true,
};

export const rifePrefs = signal<RifePreferences>({ ...DEFAULT_RIFE_PREFS });
export const rifeCapabilities = signal<RifeCapabilities | null>(null);
export const rifePrewarming = signal<boolean>(false);

export function updateRifePrefs(patch: Partial<RifePreferences>): void {
  rifePrefs.set({ ...rifePrefs(), ...patch });
}

export function parseRifeCapabilities(rawJson: string): RifeCapabilities {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    return {
      mpvVapourSynthSupported: Boolean(obj.mpvVapourSynthSupported),
      vsrifeAvailable: Boolean(obj.vsrifeAvailable),
      trtAvailable: Boolean(obj.trtAvailable),
      trtCacheDir: typeof obj.trtCacheDir === "string" ? obj.trtCacheDir : "",
      trtCachedEngines:
        typeof obj.trtCachedEngines === "number" && Number.isFinite(obj.trtCachedEngines)
          ? Math.max(0, Math.floor(obj.trtCachedEngines))
          : 0,
    };
  } catch {
    return {
      mpvVapourSynthSupported: false,
      vsrifeAvailable: false,
      trtAvailable: false,
      trtCacheDir: "",
      trtCachedEngines: 0,
    };
  }
}

export function refreshRifeCapabilities(): RifeCapabilities {
  try {
    const caps = parseRifeCapabilities(MpvInfo.probeRifeCapabilities());
    rifeCapabilities.set(caps);
    return caps;
  } catch (err) {
    logger.warn("rife", "探测 RIFE 补帧环境能力失败", {
      code: "rife.probe_failed",
      err,
    });
    const fallback: RifeCapabilities = {
      mpvVapourSynthSupported: false,
      vsrifeAvailable: false,
      trtAvailable: false,
      trtCacheDir: "",
      trtCachedEngines: 0,
    };
    rifeCapabilities.set(fallback);
    return fallback;
  }
}

export interface RifePrewarmResult {
  ok: boolean;
  cachedEngines: number;
  detail: string;
}

export async function prewarmRifeEngine(): Promise<RifePrewarmResult> {
  if (rifePrewarming()) {
    return { ok: false, cachedEngines: rifeCapabilities()?.trtCachedEngines ?? 0, detail: "busy" };
  }
  rifePrewarming.set(true);
  try {
    const raw = await MpvInfo.prewarmRifeEngine(JSON.stringify(rifePrefs()));
    const parsed = JSON.parse(raw) as Partial<RifePrewarmResult>;
    refreshRifeCapabilities();
    const result = {
      ok: Boolean(parsed.ok),
      cachedEngines: typeof parsed.cachedEngines === "number" ? parsed.cachedEngines : 0,
      detail: typeof parsed.detail === "string" ? parsed.detail : "",
    };
    if (!result.ok) {
      logger.error("rife", "RIFE TensorRT 引擎预热失败", {
        code: "rife.prewarm_failed",
        error: result.detail || "prewarm returned ok=false",
        context: { model: rifePrefs().model, mode: rifePrefs().mode },
      });
    }
    return result;
  } catch (err) {
    logger.error("rife", "RIFE 引擎预热异常", {
      code: "rife.prewarm_error",
      err,
      context: { model: rifePrefs().model, mode: rifePrefs().mode },
    });
    return {
      ok: false,
      cachedEngines: rifeCapabilities()?.trtCachedEngines ?? 0,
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

/** Returns true when RIFE is combined with heavy neural shaders that multiply GPU load. */
export function shouldWarnRifeHeavyShader(
  rifeEnabled: boolean,
  activeShaders: string[],
): boolean {
  if (!rifeEnabled || activeShaders.length === 0) return false;
  return activeShaders.some((s) =>
    HEAVY_SHADER_PATTERNS.some((pattern) => s.includes(pattern)),
  );
}
