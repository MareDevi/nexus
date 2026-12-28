import { signal } from "nsh";
import { MpvInfo } from "nexus-mpv";

export type RifeBackend =
  | "vs-rife-vulkan"
  | "vsncnn-vk"
  | "vstrt"
  | "vsort-cuda"
  | "vsov"
  | "vsort-cpu";
export type RifeMode = "2x" | "60fps";

export const RIFE_BACKENDS: RifeBackend[] = [
  "vs-rife-vulkan",
  "vsncnn-vk",
  "vstrt",
  "vsort-cuda",
  "vsov",
  "vsort-cpu",
];

export interface RifePreferences {
  enabled: boolean;
  backend: RifeBackend;
  mode: RifeMode;
  sceneThreshold: number;
  bypassAbove1080p: boolean;
}

export interface RifeCapabilities {
  mpvVapourSynthSupported: boolean;
  vsmlrtAvailable: boolean;
  availableBackends: RifeBackend[];
  rifeDataDir: string;
  modelsDir: string;
  detectedModels: string[];
}

export const DEFAULT_RIFE_PREFS: RifePreferences = {
  enabled: false,
  backend: "vs-rife-vulkan",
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
    const backends = Array.isArray(obj.availableBackends)
      ? obj.availableBackends.filter((b): b is RifeBackend =>
          typeof b === "string" && (RIFE_BACKENDS as string[]).includes(b),
        )
      : [];
    const detectedModels = Array.isArray(obj.detectedModels)
      ? obj.detectedModels.filter((m): m is string => typeof m === "string")
      : [];
    return {
      mpvVapourSynthSupported: Boolean(obj.mpvVapourSynthSupported),
      vsmlrtAvailable: Boolean(obj.vsmlrtAvailable),
      availableBackends: backends,
      rifeDataDir: typeof obj.rifeDataDir === "string" ? obj.rifeDataDir : "",
      modelsDir: typeof obj.modelsDir === "string" ? obj.modelsDir : "",
      detectedModels,
    };
  } catch {
    return {
      mpvVapourSynthSupported: false,
      vsmlrtAvailable: false,
      availableBackends: [],
      rifeDataDir: "",
      modelsDir: "",
      detectedModels: [],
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
      vsmlrtAvailable: false,
      availableBackends: [],
      rifeDataDir: "",
      modelsDir: "",
      detectedModels: [],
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
