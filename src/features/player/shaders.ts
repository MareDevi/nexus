export type ShaderRole =
  | "luma-upscale"
  | "chroma-upscale"
  | "downscale"
  | "restore"
  | "line-art"
  | "sharpen"
  | "utility";

export type ShaderTier = "light" | "medium" | "heavy";

export interface BuiltinShaderInfo {
  id: string;
  name: string;
  role: ShaderRole;
  tier: ShaderTier;
  group: "general" | "anime4k";
}

export interface BuiltinShaderPreset {
  id: string;
  nameKey: string;
  fallbackName: string;
  descriptionKey: string;
  defaultShortcut: string;
  shaders: readonly string[];
  builtin: true;
}

export interface CustomShaderPreset {
  id: string;
  name: string;
  shaders: string[];
  shortcut?: string;
}

export interface ShaderPreferences {
  activePresetId: string;
  builtinShortcuts: Record<string, string>;
  customPresets: CustomShaderPreset[];
}

export interface ResolvedShaderPreset {
  id: string;
  name: string;
  nameKey?: string;
  descriptionKey?: string;
  shaders: string[];
  shortcut: string;
  builtin: boolean;
}

export interface PipelineWarning {
  code: "duplicate-shader" | "multiple-luma-upscalers" | "multiple-chroma-upscalers";
  shaders: string[];
}

export type ShortcutValidationResult =
  | { ok: true }
  | {
      ok: false;
      reason: "reserved-player" | "reserved-app" | "duplicate-preset";
      conflictPresetId?: string;
      conflictPresetName?: string;
    };

export const BUILTIN_SHADERS: readonly BuiltinShaderInfo[] = [
  // General & ArtCNN & Prescalers
  { id: "ravu-zoom-ar-r3.hook", name: "RAVU-Zoom AR R3", role: "luma-upscale", tier: "heavy", group: "general" },
  { id: "ravu-lite-ar-r4.hook", name: "RAVU-Lite AR R4", role: "luma-upscale", tier: "medium", group: "general" },
  { id: "FSRCNNX_x2_16-0-4-1.glsl", name: "FSRCNNX x2 16-0-4-1", role: "luma-upscale", tier: "heavy", group: "general" },
  { id: "ArtCNN_C4F32.glsl", name: "ArtCNN C4F32", role: "luma-upscale", tier: "heavy", group: "general" },
  { id: "ArtCNN_C4F16.glsl", name: "ArtCNN C4F16", role: "luma-upscale", tier: "medium", group: "general" },
  { id: "SSimSuperRes.glsl", name: "SSimSuperRes", role: "luma-upscale", tier: "light", group: "general" },
  { id: "CfL_Prediction.glsl", name: "CfL Prediction", role: "chroma-upscale", tier: "medium", group: "general" },
  { id: "CfL_Prediction_Lite.glsl", name: "CfL Prediction Lite", role: "chroma-upscale", tier: "light", group: "general" },
  { id: "SSimDownscaler.glsl", name: "SSimDownscaler", role: "downscale", tier: "light", group: "general" },
  { id: "adaptive-sharpen.glsl", name: "Adaptive Sharpen", role: "sharpen", tier: "light", group: "general" },

  // Anime4K Utility & Pre-downscale
  { id: "Anime4K_Clamp_Highlights.glsl", name: "Anime4K Clamp Highlights", role: "utility", tier: "light", group: "anime4k" },
  { id: "Anime4K_AutoDownscalePre_x2.glsl", name: "Anime4K AutoDownscalePre x2", role: "downscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_AutoDownscalePre_x4.glsl", name: "Anime4K AutoDownscalePre x4", role: "downscale", tier: "light", group: "anime4k" },

  // Anime4K Restore / Deblur / Denoise
  { id: "Anime4K_Restore_CNN_S.glsl", name: "Anime4K Restore CNN S", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_M.glsl", name: "Anime4K Restore CNN M", role: "restore", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_L.glsl", name: "Anime4K Restore CNN L", role: "restore", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_VL.glsl", name: "Anime4K Restore CNN VL", role: "restore", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_UL.glsl", name: "Anime4K Restore CNN UL", role: "restore", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_Soft_S.glsl", name: "Anime4K Restore CNN Soft S", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_Soft_M.glsl", name: "Anime4K Restore CNN Soft M", role: "restore", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_Soft_L.glsl", name: "Anime4K Restore CNN Soft L", role: "restore", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_Soft_VL.glsl", name: "Anime4K Restore CNN Soft VL", role: "restore", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Restore_CNN_Soft_UL.glsl", name: "Anime4K Restore CNN Soft UL", role: "restore", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Deblur_DoG.glsl", name: "Anime4K Deblur DoG", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Deblur_Original.glsl", name: "Anime4K Deblur Original", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Denoise_Bilateral_Mean.glsl", name: "Anime4K Denoise Bilateral Mean", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Denoise_Bilateral_Median.glsl", name: "Anime4K Denoise Bilateral Median", role: "restore", tier: "light", group: "anime4k" },
  { id: "Anime4K_Denoise_Bilateral_Mode.glsl", name: "Anime4K Denoise Bilateral Mode", role: "restore", tier: "light", group: "anime4k" },

  // Anime4K Line Art
  { id: "Anime4K_Darken_VeryFast.glsl", name: "Anime4K Darken VeryFast", role: "line-art", tier: "light", group: "anime4k" },
  { id: "Anime4K_Darken_Fast.glsl", name: "Anime4K Darken Fast", role: "line-art", tier: "light", group: "anime4k" },
  { id: "Anime4K_Darken_HQ.glsl", name: "Anime4K Darken HQ", role: "line-art", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Thin_VeryFast.glsl", name: "Anime4K Thin VeryFast", role: "line-art", tier: "light", group: "anime4k" },
  { id: "Anime4K_Thin_Fast.glsl", name: "Anime4K Thin Fast", role: "line-art", tier: "light", group: "anime4k" },
  { id: "Anime4K_Thin_HQ.glsl", name: "Anime4K Thin HQ", role: "line-art", tier: "medium", group: "anime4k" },

  // Anime4K Upscale
  { id: "Anime4K_Upscale_CNN_x2_S.glsl", name: "Anime4K Upscale CNN x2 S", role: "luma-upscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_Upscale_CNN_x2_M.glsl", name: "Anime4K Upscale CNN x2 M", role: "luma-upscale", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Upscale_CNN_x2_L.glsl", name: "Anime4K Upscale CNN x2 L", role: "luma-upscale", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Upscale_CNN_x2_VL.glsl", name: "Anime4K Upscale CNN x2 VL", role: "luma-upscale", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Upscale_CNN_x2_UL.glsl", name: "Anime4K Upscale CNN x2 UL", role: "luma-upscale", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Upscale_Denoise_CNN_x2_S.glsl", name: "Anime4K Upscale+Denoise CNN x2 S", role: "luma-upscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_Upscale_Denoise_CNN_x2_M.glsl", name: "Anime4K Upscale+Denoise CNN x2 M", role: "luma-upscale", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Upscale_Denoise_CNN_x2_L.glsl", name: "Anime4K Upscale+Denoise CNN x2 L", role: "luma-upscale", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Upscale_Denoise_CNN_x2_VL.glsl", name: "Anime4K Upscale+Denoise CNN x2 VL", role: "luma-upscale", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Upscale_Denoise_CNN_x2_UL.glsl", name: "Anime4K Upscale+Denoise CNN x2 UL", role: "luma-upscale", tier: "heavy", group: "anime4k" },
  { id: "Anime4K_Upscale_Deblur_DoG_x2.glsl", name: "Anime4K Upscale+Deblur DoG x2", role: "luma-upscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_Upscale_Deblur_Original_x2.glsl", name: "Anime4K Upscale+Deblur Original x2", role: "luma-upscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_Upscale_DoG_x2.glsl", name: "Anime4K Upscale DoG x2", role: "luma-upscale", tier: "light", group: "anime4k" },
  { id: "Anime4K_Upscale_DTD_x2.glsl", name: "Anime4K Upscale DTD x2", role: "luma-upscale", tier: "medium", group: "anime4k" },
  { id: "Anime4K_Upscale_Original_x2.glsl", name: "Anime4K Upscale Original x2", role: "luma-upscale", tier: "light", group: "anime4k" },
];

export const BUILTIN_SHADER_MAP: ReadonlyMap<string, BuiltinShaderInfo> = new Map(
  BUILTIN_SHADERS.map((shader) => [shader.id, shader]),
);

export const BUILTIN_SHADER_PRESETS: readonly BuiltinShaderPreset[] = [
  {
    id: "off",
    nameKey: "shaders.preset.off",
    fallbackName: "Off (MPV Scaler)",
    descriptionKey: "shaders.preset.offDesc",
    defaultShortcut: "Ctrl+0",
    shaders: [],
    builtin: true,
  },
  {
    id: "default-ravu",
    nameKey: "shaders.preset.defaultRavu",
    fallbackName: "Default: RAVU-Zoom",
    descriptionKey: "shaders.preset.defaultRavuDesc",
    defaultShortcut: "Ctrl+1",
    shaders: ["ravu-zoom-ar-r3.hook", "CfL_Prediction.glsl", "SSimDownscaler.glsl"],
    builtin: true,
  },
  {
    id: "live-action-hq",
    nameKey: "shaders.preset.liveActionHq",
    fallbackName: "Live Action HQ (FSRCNNX)",
    descriptionKey: "shaders.preset.liveActionHqDesc",
    defaultShortcut: "Ctrl+2",
    shaders: ["FSRCNNX_x2_16-0-4-1.glsl", "CfL_Prediction.glsl", "SSimDownscaler.glsl"],
    builtin: true,
  },
  {
    id: "lightweight",
    nameKey: "shaders.preset.lightweight",
    fallbackName: "Lightweight",
    descriptionKey: "shaders.preset.lightweightDesc",
    defaultShortcut: "Ctrl+3",
    shaders: ["CfL_Prediction.glsl", "SSimDownscaler.glsl", "SSimSuperRes.glsl"],
    builtin: true,
  },
  {
    id: "anime-hq",
    nameKey: "shaders.preset.animeHq",
    fallbackName: "Anime HQ (ArtCNN C4F32)",
    descriptionKey: "shaders.preset.animeHqDesc",
    defaultShortcut: "Ctrl+4",
    shaders: ["ArtCNN_C4F32.glsl", "CfL_Prediction.glsl", "SSimDownscaler.glsl"],
    builtin: true,
  },
  {
    id: "anime-light",
    nameKey: "shaders.preset.animeLight",
    fallbackName: "Anime Light (ArtCNN C4F16)",
    descriptionKey: "shaders.preset.animeLightDesc",
    defaultShortcut: "Ctrl+5",
    shaders: ["ArtCNN_C4F16.glsl", "CfL_Prediction.glsl", "SSimDownscaler.glsl"],
    builtin: true,
  },
  {
    id: "anime4k-a-hq",
    nameKey: "shaders.preset.anime4kAHq",
    fallbackName: "Anime4K Mode A (HQ)",
    descriptionKey: "shaders.preset.anime4kAHqDesc",
    defaultShortcut: "Ctrl+6",
    shaders: [
      "Anime4K_Clamp_Highlights.glsl",
      "Anime4K_Restore_CNN_VL.glsl",
      "Anime4K_Upscale_CNN_x2_VL.glsl",
      "Anime4K_AutoDownscalePre_x2.glsl",
      "Anime4K_AutoDownscalePre_x4.glsl",
      "Anime4K_Upscale_CNN_x2_M.glsl",
    ],
    builtin: true,
  },
  {
    id: "anime4k-b-hq",
    nameKey: "shaders.preset.anime4kBHq",
    fallbackName: "Anime4K Mode B (HQ)",
    descriptionKey: "shaders.preset.anime4kBHqDesc",
    defaultShortcut: "Ctrl+7",
    shaders: [
      "Anime4K_Clamp_Highlights.glsl",
      "Anime4K_Restore_CNN_Soft_VL.glsl",
      "Anime4K_Upscale_CNN_x2_VL.glsl",
      "Anime4K_AutoDownscalePre_x2.glsl",
      "Anime4K_AutoDownscalePre_x4.glsl",
      "Anime4K_Upscale_CNN_x2_M.glsl",
    ],
    builtin: true,
  },
];

export function defaultShaderPreferences(): ShaderPreferences {
  return {
    activePresetId: "off",
    builtinShortcuts: {},
    customPresets: [],
  };
}

export function sanitizeShaderPreferences(
  raw?: Partial<ShaderPreferences> | null,
): ShaderPreferences {
  if (!raw || typeof raw !== "object") {
    return defaultShaderPreferences();
  }

  const builtinShortcuts: Record<string, string> = {};
  if (raw.builtinShortcuts && typeof raw.builtinShortcuts === "object") {
    const validBuiltinIds = new Set(BUILTIN_SHADER_PRESETS.map((p) => p.id));
    for (const [key, val] of Object.entries(raw.builtinShortcuts)) {
      if (validBuiltinIds.has(key) && typeof val === "string") {
        builtinShortcuts[key] = val.trim();
      }
    }
  }

  const customPresets: CustomShaderPreset[] = [];
  const seenCustomIds = new Set<string>();
  const builtinIds = new Set(BUILTIN_SHADER_PRESETS.map((p) => p.id));
  if (Array.isArray(raw.customPresets)) {
    for (const item of raw.customPresets) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (!id || !name || seenCustomIds.has(id) || builtinIds.has(id)) continue;
      seenCustomIds.add(id);
      const shaders = Array.isArray(item.shaders)
        ? item.shaders.filter(
            (s): s is string => typeof s === "string" && BUILTIN_SHADER_MAP.has(s),
          )
        : [];
      const shortcut =
        typeof item.shortcut === "string" && item.shortcut.trim()
          ? item.shortcut.trim()
          : undefined;
      customPresets.push({ id, name, shaders, ...(shortcut ? { shortcut } : {}) });
    }
  }

  const allIds = new Set([...builtinIds, ...seenCustomIds]);
  const activePresetId =
    typeof raw.activePresetId === "string" && allIds.has(raw.activePresetId)
      ? raw.activePresetId
      : "off";

  return {
    activePresetId,
    builtinShortcuts,
    customPresets,
  };
}

export function resolveAllShaderPresets(prefs: ShaderPreferences): ResolvedShaderPreset[] {
  const builtins: ResolvedShaderPreset[] = BUILTIN_SHADER_PRESETS.map((p) => ({
    id: p.id,
    name: p.fallbackName,
    nameKey: p.nameKey,
    descriptionKey: p.descriptionKey,
    shaders: [...p.shaders],
    shortcut: Object.prototype.hasOwnProperty.call(prefs.builtinShortcuts, p.id)
      ? prefs.builtinShortcuts[p.id] ?? ""
      : p.defaultShortcut,
    builtin: true,
  }));

  const customs: ResolvedShaderPreset[] = prefs.customPresets.map((p) => ({
    id: p.id,
    name: p.name,
    shaders: [...p.shaders],
    shortcut: p.shortcut?.trim() ?? "",
    builtin: false,
  }));

  return [...builtins, ...customs];
}

export function resolveActiveShaderPreset(prefs: ShaderPreferences): ResolvedShaderPreset {
  const all = resolveAllShaderPresets(prefs);
  return all.find((p) => p.id === prefs.activePresetId) ?? all[0]!;
}

export function findPresetByShortcut(
  mpvKey: string | null | undefined,
  prefs: ShaderPreferences,
): ResolvedShaderPreset | null {
  const normalized = mpvKey?.trim().toLowerCase();
  if (!normalized) return null;
  const all = resolveAllShaderPresets(prefs);
  return all.find((p) => p.shortcut.trim().toLowerCase() === normalized) ?? null;
}

const RESERVED_PLAYER_KEYS = new Set([
  "space",
  " ",
  "k",
  "left",
  "right",
  "up",
  "down",
  "arrowleft",
  "arrowright",
  "arrowup",
  "arrowdown",
  "m",
  "f",
  "i",
  "enter",
  "esc",
  "escape",
]);

const RESERVED_APP_SHORTCUTS = new Set([
  "ctrl+k",
  "ctrl+,",
  "meta+k",
  "meta+,",
  "cmd+k",
  "cmd+,",
]);

export function validateShaderShortcut(
  key: string,
  targetPresetId: string,
  allPresets: readonly ResolvedShaderPreset[],
): ShortcutValidationResult {
  const normalized = key.trim().toLowerCase();
  if (!normalized) {
    return { ok: true };
  }
  if (RESERVED_APP_SHORTCUTS.has(normalized)) {
    return { ok: false, reason: "reserved-app" };
  }
  const withoutShift = normalized.startsWith("shift+")
    ? normalized.slice("shift+".length)
    : normalized;
  if (RESERVED_PLAYER_KEYS.has(normalized) || RESERVED_PLAYER_KEYS.has(withoutShift)) {
    return { ok: false, reason: "reserved-player" };
  }
  const conflict = allPresets.find(
    (p) => p.id !== targetPresetId && p.shortcut.trim().toLowerCase() === normalized,
  );
  if (conflict) {
    return {
      ok: false,
      reason: "duplicate-preset",
      conflictPresetId: conflict.id,
      conflictPresetName: conflict.name,
    };
  }
  return { ok: true };
}

export function detectPipelineWarnings(shaders: readonly string[]): PipelineWarning[] {
  const warnings: PipelineWarning[] = [];

  // 1. Duplicate exact shader entries
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of shaders) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  if (duplicates.size > 0) {
    warnings.push({ code: "duplicate-shader", shaders: [...duplicates] });
  }

  // 2. Multiple conflicting luma upscalers:
  // Anime4K intentionally chains two Anime4K upscalers with AutoDownscalePre between them,
  // so only warn when >1 general luma upscaler is present OR general + Anime4K upscalers are mixed.
  const lumaInfos = shaders
    .map((id) => BUILTIN_SHADER_MAP.get(id))
    .filter((info): info is BuiltinShaderInfo => info?.role === "luma-upscale");
  const generalLuma = lumaInfos.filter((i) => i.group === "general");
  const anime4kLuma = lumaInfos.filter((i) => i.group === "anime4k");
  if (generalLuma.length > 1 || (generalLuma.length >= 1 && anime4kLuma.length >= 1)) {
    warnings.push({
      code: "multiple-luma-upscalers",
      shaders: [...new Set(lumaInfos.map((i) => i.id))],
    });
  }

  // 3. Multiple chroma upscalers
  const chromaInfos = shaders
    .map((id) => BUILTIN_SHADER_MAP.get(id))
    .filter((info): info is BuiltinShaderInfo => info?.role === "chroma-upscale");
  if (chromaInfos.length > 1) {
    warnings.push({
      code: "multiple-chroma-upscalers",
      shaders: [...new Set(chromaInfos.map((i) => i.id))],
    });
  }

  return warnings;
}

export function clonePresetToCustom(
  source: ResolvedShaderPreset,
  existingCustom: readonly CustomShaderPreset[],
  copySuffix = "Copy",
): CustomShaderPreset {
  const existingIds = new Set(existingCustom.map((p) => p.id));
  let seq = existingCustom.length + 1;
  let id = `custom-${seq}`;
  while (existingIds.has(id)) {
    seq += 1;
    id = `custom-${seq}`;
  }

  const baseName = `${source.name} (${copySuffix})`;
  const existingNames = new Set(existingCustom.map((p) => p.name));
  let name = baseName;
  let n = 2;
  while (existingNames.has(name)) {
    name = `${source.name} (${copySuffix} ${n})`;
    n += 1;
  }

  return {
    id,
    name,
    shaders: [...source.shaders],
  };
}

export function formatShaderSummary(shaders: readonly string[]): string {
  if (shaders.length === 0) return "";
  return shaders
    .map((id) => BUILTIN_SHADER_MAP.get(id)?.name ?? id.replace(/\.(glsl|hook)$/, ""))
    .join(" → ");
}
