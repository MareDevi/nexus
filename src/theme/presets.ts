import { t } from "nsh/i18n";
import type { Theme } from "nsh";

export type AppearanceMode = "system" | "dark" | "light";
export type RadiusPresetPx = 0 | 4 | 8 | 12 | 16;

export const FONT_SCALE_PRESETS = ["system", 0.85, 0.9, 1, 1.1, 1.2, 1.3] as const;
export type FontScalePreference = (typeof FONT_SCALE_PRESETS)[number];

export interface TypographyTheme {
  readonly uiFontFamily?: string | null;
  readonly monoFontFamily?: string | null;
}

export function isValidFontScale(value: unknown): value is FontScalePreference {
  return (FONT_SCALE_PRESETS as readonly unknown[]).includes(value);
}

export function formatFontStack(family: string | null | undefined, fallback: "sans-serif" | "monospace"): string | null {
  const trimmed = family?.trim();
  if (!trimmed) return null;
  if (trimmed.includes(",")) return trimmed;
  const escaped = trimmed.replace(/"/g, '\\"');
  return `"${escaped}", ${fallback}`;
}

export interface RadiusPreset {
  readonly px: RadiusPresetPx;
  readonly labelKey: "theme.radius0" | "theme.radius4" | "theme.radius8" | "theme.radius12" | "theme.radius16";
}

export interface RadiusScale {
  readonly base: number;
  readonly xs: number;
  readonly sm: number;
  readonly md: number;
  readonly lg: number;
  readonly xl: number;
}

export interface ThemePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly swatches: readonly [string, string, string];
  readonly supportsLight?: boolean;
  readonly supportsDark?: boolean;
  readonly cssVars: {
    readonly theme?: Record<string, string | number>;
    readonly light: Record<string, string>;
    readonly dark: Record<string, string>;
  };
}

export const RADIUS_PRESETS: readonly RadiusPreset[] = [
  { px: 0, labelKey: "theme.radius0" },
  { px: 4, labelKey: "theme.radius4" },
  { px: 8, labelKey: "theme.radius8" },
  { px: 12, labelKey: "theme.radius12" },
  { px: 16, labelKey: "theme.radius16" },
];

export const DEFAULT_RADIUS_PX: RadiusPresetPx = 8;

export function computeRadiusScale(basePx: number): RadiusScale {
  const clamped = Math.max(0, Math.round(basePx));
  if (clamped === 0) {
    return { base: 0, xs: 0, sm: 0, md: 0, lg: 0, xl: 0 };
  }
  const xs = Math.min(4, Math.max(2, Math.round(clamped * 0.35)));
  const sm = Math.min(6, Math.max(2, Math.round(clamped * 0.5)));
  const md = Math.min(10, Math.max(2, Math.round(clamped * 0.75)));
  const lg = clamped;
  const xl = clamped + Math.min(4, Math.max(2, Math.round(clamped * 0.5)));
  return { base: clamped, xs, sm, md, lg, xl };
}

export const REQUIRED_SEMANTIC_TOKENS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "border",
  "input",
  "ring",
] as const;

/**
 * Built-in Theme Preset Registry:
 * 1. Nexus Neutral (default pure monochrome graphite dark / paper light, zero purple tint)
 * 2. Catppuccin (Latte light / Mocha dark, plus Frappé & Macchiato dark variants)
 * 3. Nord (Snow Storm light / Polar Night dark)
 */
export const BUILTIN_THEME_PRESETS: readonly ThemePreset[] = [
  {
    id: "nexus-neutral",
    name: "Neutral",
    description: "Pure neutral graphite dark / paper-white light",
    swatches: ["#09090b", "#151517", "#f4f4f5"],
    cssVars: {
      light: {
        background: "#fafafa",
        foreground: "#09090b",
        card: "#ffffff",
        "card-foreground": "#09090b",
        popover: "#ffffff",
        "popover-foreground": "#09090b",
        primary: "#18181b",
        "primary-foreground": "#fafafa",
        secondary: "#f4f4f5",
        "secondary-foreground": "#18181b",
        muted: "#f4f4f5",
        "muted-foreground": "#71717a",
        accent: "#f4f4f5",
        "accent-foreground": "#18181b",
        destructive: "#dc2626",
        "destructive-foreground": "#fafafa",
        border: "#e4e4e7",
        input: "#e4e4e7",
        ring: "#a1a1aa",
      },
      dark: {
        background: "#09090b",
        foreground: "#f4f4f5",
        card: "#151517",
        "card-foreground": "#f4f4f5",
        popover: "#151517",
        "popover-foreground": "#f4f4f5",
        primary: "#f4f4f5",
        "primary-foreground": "#09090b",
        secondary: "#1c1c1f",
        "secondary-foreground": "#f4f4f5",
        muted: "#1c1c1f",
        "muted-foreground": "#a1a1aa",
        accent: "#242428",
        "accent-foreground": "#f4f4f5",
        destructive: "#ef4444",
        "destructive-foreground": "#fafafa",
        border: "#27272a",
        input: "#27272a",
        ring: "#71717a",
      },
    },
  },
  {
    id: "catppuccin",
    name: "Catppuccin",
    description: "Latte light / Mocha dark",
    swatches: ["#1e1e2e", "#313244", "#89b4fa"],
    cssVars: {
      light: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        card: "#e6e9ef",
        "card-foreground": "#4c4f69",
        popover: "#e6e9ef",
        "popover-foreground": "#4c4f69",
        primary: "#1e66f5",
        "primary-foreground": "#eff1f5",
        secondary: "#dce0e8",
        "secondary-foreground": "#4c4f69",
        muted: "#dce0e8",
        "muted-foreground": "#6c6f85",
        accent: "#ccd0da",
        "accent-foreground": "#4c4f69",
        destructive: "#d20f39",
        "destructive-foreground": "#eff1f5",
        border: "#bcc0cc",
        input: "#bcc0cc",
        ring: "#1e66f5",
      },
      dark: {
        background: "#1e1e2e",
        foreground: "#cdd6f4",
        card: "#181825",
        "card-foreground": "#cdd6f4",
        popover: "#181825",
        "popover-foreground": "#cdd6f4",
        primary: "#89b4fa",
        "primary-foreground": "#11111b",
        secondary: "#313244",
        "secondary-foreground": "#cdd6f4",
        muted: "#313244",
        "muted-foreground": "#a6adc8",
        accent: "#45475a",
        "accent-foreground": "#cdd6f4",
        destructive: "#f38ba8",
        "destructive-foreground": "#11111b",
        border: "#313244",
        input: "#45475a",
        ring: "#89b4fa",
      },
    },
  },
  {
    id: "catppuccin-macchiato",
    name: "Catppuccin Macchiato",
    description: "Catppuccin Macchiato soft dark",
    swatches: ["#24273a", "#363a4f", "#8aadf4"],
    supportsLight: false,
    supportsDark: true,
    cssVars: {
      light: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        card: "#e6e9ef",
        "card-foreground": "#4c4f69",
        popover: "#e6e9ef",
        "popover-foreground": "#4c4f69",
        primary: "#1e66f5",
        "primary-foreground": "#eff1f5",
        secondary: "#dce0e8",
        "secondary-foreground": "#4c4f69",
        muted: "#dce0e8",
        "muted-foreground": "#6c6f85",
        accent: "#ccd0da",
        "accent-foreground": "#4c4f69",
        destructive: "#d20f39",
        "destructive-foreground": "#eff1f5",
        border: "#bcc0cc",
        input: "#bcc0cc",
        ring: "#1e66f5",
      },
      dark: {
        background: "#24273a",
        foreground: "#cad3f5",
        card: "#1e2030",
        "card-foreground": "#cad3f5",
        popover: "#1e2030",
        "popover-foreground": "#cad3f5",
        primary: "#8aadf4",
        "primary-foreground": "#181926",
        secondary: "#363a4f",
        "secondary-foreground": "#cad3f5",
        muted: "#363a4f",
        "muted-foreground": "#a5adcb",
        accent: "#494d64",
        "accent-foreground": "#cad3f5",
        destructive: "#ed8796",
        "destructive-foreground": "#181926",
        border: "#363a4f",
        input: "#494d64",
        ring: "#8aadf4",
      },
    },
  },
  {
    id: "catppuccin-frappe",
    name: "Catppuccin Frappé",
    description: "Catppuccin Frappé muted dark",
    swatches: ["#303446", "#414559", "#8caaee"],
    supportsLight: false,
    supportsDark: true,
    cssVars: {
      light: {
        background: "#eff1f5",
        foreground: "#4c4f69",
        card: "#e6e9ef",
        "card-foreground": "#4c4f69",
        popover: "#e6e9ef",
        "popover-foreground": "#4c4f69",
        primary: "#1e66f5",
        "primary-foreground": "#eff1f5",
        secondary: "#dce0e8",
        "secondary-foreground": "#4c4f69",
        muted: "#dce0e8",
        "muted-foreground": "#6c6f85",
        accent: "#ccd0da",
        "accent-foreground": "#4c4f69",
        destructive: "#d20f39",
        "destructive-foreground": "#eff1f5",
        border: "#bcc0cc",
        input: "#bcc0cc",
        ring: "#1e66f5",
      },
      dark: {
        background: "#303446",
        foreground: "#c6d0f5",
        card: "#292c3c",
        "card-foreground": "#c6d0f5",
        popover: "#292c3c",
        "popover-foreground": "#c6d0f5",
        primary: "#8caaee",
        "primary-foreground": "#232634",
        secondary: "#414559",
        "secondary-foreground": "#c6d0f5",
        muted: "#414559",
        "muted-foreground": "#a5adce",
        accent: "#51576d",
        "accent-foreground": "#c6d0f5",
        destructive: "#e78284",
        "destructive-foreground": "#232634",
        border: "#414559",
        input: "#51576d",
        ring: "#8caaee",
      },
    },
  },
  {
    id: "nord",
    name: "Nord",
    description: "Polar night dark / Snow storm light",
    swatches: ["#2e3440", "#3b4252", "#88c0d0"],
    cssVars: {
      light: {
        background: "#eceff4",
        foreground: "#2e3440",
        card: "#f8f9fb",
        "card-foreground": "#2e3440",
        popover: "#f8f9fb",
        "popover-foreground": "#2e3440",
        primary: "#5e81ac",
        "primary-foreground": "#eceff4",
        secondary: "#e5e9f0",
        "secondary-foreground": "#2e3440",
        muted: "#e5e9f0",
        "muted-foreground": "#4c566a",
        accent: "#d8dee9",
        "accent-foreground": "#2e3440",
        destructive: "#bf616a",
        "destructive-foreground": "#eceff4",
        border: "#d8dee9",
        input: "#d8dee9",
        ring: "#5e81ac",
      },
      dark: {
        background: "#2e3440",
        foreground: "#eceff4",
        card: "#3b4252",
        "card-foreground": "#eceff4",
        popover: "#3b4252",
        "popover-foreground": "#eceff4",
        primary: "#88c0d0",
        "primary-foreground": "#2e3440",
        secondary: "#434c5e",
        "secondary-foreground": "#eceff4",
        muted: "#434c5e",
        "muted-foreground": "#d8dee9",
        accent: "#4c566a",
        "accent-foreground": "#eceff4",
        destructive: "#bf616a",
        "destructive-foreground": "#eceff4",
        border: "#434c5e",
        input: "#4c566a",
        ring: "#88c0d0",
      },
    },
  },
];

export function findThemePreset(
  id: string,
  customPresets: readonly ThemePreset[] = [],
): ThemePreset {
  const all = [...BUILTIN_THEME_PRESETS, ...customPresets];
  return all.find((p) => p.id === id) ?? BUILTIN_THEME_PRESETS[0];
}

const PRESET_NAME_KEYS = {
  "nexus-neutral": "theme.presetNeutral",
  "catppuccin": "theme.presetCatppuccin",
  "catppuccin-macchiato": "theme.presetMacchiato",
  "nord": "theme.presetNord",
} as const;

const PRESET_DESCRIPTION_KEYS = {
  "nexus-neutral": "theme.presetNeutralDesc",
  "catppuccin": "theme.presetCatppuccinDesc",
  "catppuccin-macchiato": "theme.presetMacchiatoDesc",
  "nord": "theme.presetNordDesc",
} as const;

const LIGHT_TONE_NAME_KEYS = {
  "nexus-neutral": "theme.paletteNeutralLight",
  "catppuccin": "theme.paletteCatppuccinLatte",
  "nord": "theme.paletteNordLight",
} as const;

const DARK_TONE_NAME_KEYS = {
  "nexus-neutral": "theme.paletteNeutralDark",
  "catppuccin": "theme.paletteCatppuccinMocha",
  "catppuccin-macchiato": "theme.paletteCatppuccinMacchiato",
  "catppuccin-frappe": "theme.paletteCatppuccinFrappe",
  "nord": "theme.paletteNordDark",
} as const;

export function themePresetName(preset: ThemePreset): string {
  const key = PRESET_NAME_KEYS[preset.id as keyof typeof PRESET_NAME_KEYS];
  return key ? t(key) : preset.name;
}

export function themePresetToneName(preset: ThemePreset, tone: "light" | "dark"): string {
  const map = tone === "light" ? LIGHT_TONE_NAME_KEYS : DARK_TONE_NAME_KEYS;
  const key = map[preset.id as keyof typeof map];
  return key ? t(key) : themePresetName(preset);
}

export function themePresetDescription(preset: ThemePreset): string {
  const key = PRESET_DESCRIPTION_KEYS[preset.id as keyof typeof PRESET_DESCRIPTION_KEYS];
  return key ? t(key) : preset.description;
}

export function buildCompositeNshTheme(
  lightPreset: ThemePreset,
  darkPreset: ThemePreset,
  radiusPx: number,
  typography?: TypographyTheme,
): Theme {
  const scale = computeRadiusScale(radiusPx);
  const themeVars: Record<string, string | number> = {
    ...lightPreset.cssVars.theme,
    ...darkPreset.cssVars.theme,
    radius: `${scale.base}px`,
    "radius-xs": `${scale.xs}px`,
    "radius-sm": `${scale.sm}px`,
    "radius-md": `${scale.md}px`,
    "radius-lg": `${scale.lg}px`,
    "radius-xl": `${scale.xl}px`,
  };
  const sansStack = formatFontStack(typography?.uiFontFamily, "sans-serif");
  if (sansStack) {
    themeVars["font-sans"] = sansStack;
  }
  const monoStack = formatFontStack(typography?.monoFontFamily, "monospace");
  if (monoStack) {
    themeVars["font-mono"] = monoStack;
  }
  return {
    cssVars: {
      theme: themeVars,
      light: { ...lightPreset.cssVars.light },
      dark: { ...darkPreset.cssVars.dark },
    },
  };
}

export function buildNshTheme(preset: ThemePreset, radiusPx: number): Theme {
  return buildCompositeNshTheme(preset, preset, radiusPx);
}

export function parseCustomThemeJson(raw: string): ThemePreset {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(t("theme.invalidJson"));
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error(t("theme.notObject"));
  }

  const obj = parsed as Record<string, unknown>;
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : null;
  if (!name) {
    throw new Error(t("theme.missingName"));
  }

  const id =
    typeof obj.id === "string" && obj.id.trim()
      ? obj.id.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "-")
      : `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "theme"}`;

  const cssVars = obj.cssVars as Record<string, unknown> | undefined;
  if (!cssVars || typeof cssVars !== "object") {
    throw new Error(t("theme.missingCssVars"));
  }

  const light = cssVars.light as Record<string, unknown> | undefined;
  const dark = cssVars.dark as Record<string, unknown> | undefined;
  const hasLight = Boolean(light && typeof light === "object");
  const hasDark = Boolean(dark && typeof dark === "object");
  if (!hasLight && !hasDark) {
    throw new Error(t("theme.missingThemes"));
  }

  const cleanLight: Record<string, string> = {};
  const cleanDark: Record<string, string> = {};

  if (hasLight) {
    for (const [k, v] of Object.entries(light!)) {
      if (typeof v === "string") cleanLight[k] = v;
    }
    for (const token of REQUIRED_SEMANTIC_TOKENS) {
      if (!cleanLight[token]) {
        throw new Error(t("theme.missingLightToken", { token }));
      }
    }
  }
  if (hasDark) {
    for (const [k, v] of Object.entries(dark!)) {
      if (typeof v === "string") cleanDark[k] = v;
    }
    for (const token of REQUIRED_SEMANTIC_TOKENS) {
      if (!cleanDark[token]) {
        throw new Error(t("theme.missingDarkToken", { token }));
      }
    }
  }

  const fallback = BUILTIN_THEME_PRESETS[0];
  const resolvedLight = hasLight ? cleanLight : { ...fallback.cssVars.light };
  const resolvedDark = hasDark ? cleanDark : { ...fallback.cssVars.dark };
  const swatchSource = hasDark ? resolvedDark : resolvedLight;

  return {
    id,
    name,
    description:
      typeof obj.description === "string" && obj.description.trim()
        ? obj.description.trim()
        : t("theme.customDescription"),
    swatches: [swatchSource.background, swatchSource.card, swatchSource.primary],
    supportsLight: hasLight,
    supportsDark: hasDark,
    cssVars: {
      light: resolvedLight,
      dark: resolvedDark,
    },
  };
}
