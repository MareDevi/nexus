import { signal } from "nsh";
import { MpvInfo } from "nexus-mpv";

export type RifeMode = "2x" | "60fps";

export interface RifePreferences {
  enabled: boolean;
  mode: RifeMode;
  sceneThreshold: number;
  bypassAbove1080p: boolean;
}

export interface RifeCapabilities {
  mpvVapourSynthSupported: boolean;
  rifePluginAvailable: boolean;
  rifeDataDir: string;
}

export const DEFAULT_RIFE_PREFS: RifePreferences = {
  enabled: false,
  mode: "2x",
  sceneThreshold: 0.15,
  bypassAbove1080p: true,
};

export const rifePrefs = signal<RifePreferences>({ ...DEFAULT_RIFE_PREFS });
export const rifeCapabilities = signal<RifeCapabilities | null>(null);

export function updateRifePrefs(patch: Partial<RifePreferences>): void {
  rifePrefs.set({ ...rifePrefs(), ...patch });
}

export function parseRifeCapabilities(rawJson: string): RifeCapabilities {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    return {
      mpvVapourSynthSupported: Boolean(obj.mpvVapourSynthSupported),
      rifePluginAvailable: Boolean(obj.rifePluginAvailable),
      rifeDataDir: typeof obj.rifeDataDir === "string" ? obj.rifeDataDir : "",
    };
  } catch {
    return {
      mpvVapourSynthSupported: false,
      rifePluginAvailable: false,
      rifeDataDir: "",
    };
  }
}

export function refreshRifeCapabilities(): RifeCapabilities {
  try {
    const caps = parseRifeCapabilities(MpvInfo.probeRifeCapabilities());
    rifeCapabilities.set(caps);
    return caps;
  } catch {
    const fallback: RifeCapabilities = {
      mpvVapourSynthSupported: false,
      rifePluginAvailable: false,
      rifeDataDir: "",
    };
    rifeCapabilities.set(fallback);
    return fallback;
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
