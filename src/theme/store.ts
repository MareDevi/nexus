import { setColorScheme, setFontScale, setTheme, signal } from "nsh";
import {
  BUILTIN_THEME_PRESETS,
  DEFAULT_RADIUS_PX,
  buildCompositeNshTheme,
  computeRadiusScale,
  findThemePreset,
  isValidFontScale,
  parseCustomThemeJson,
  type AppearanceMode,
  type FontScalePreference,
  type RadiusPresetPx,
  type ThemePreset,
} from "./presets";

export interface ThemePreferences {
  appearance: AppearanceMode;
  presetId: string;
  lightPaletteId: string;
  darkPaletteId: string;
  radiusPx: RadiusPresetPx;
  playerForceDark: boolean;
  reduceMotion: boolean;
  uiFontFamily: string | null;
  monoFontFamily: string | null;
  fontScale: FontScalePreference;
}

export const DEFAULT_THEME_PREFERENCES: ThemePreferences = {
  appearance: "dark",
  presetId: "nexus-neutral",
  lightPaletteId: "nexus-neutral",
  darkPaletteId: "nexus-neutral",
  radiusPx: DEFAULT_RADIUS_PX,
  playerForceDark: true,
  reduceMotion: false,
  uiFontFamily: null,
  monoFontFamily: null,
  fontScale: "system",
};

export const appearanceMode = signal<AppearanceMode>(DEFAULT_THEME_PREFERENCES.appearance);
export const activeLightPaletteId = signal<string>(DEFAULT_THEME_PREFERENCES.lightPaletteId);
export const activeDarkPaletteId = signal<string>(DEFAULT_THEME_PREFERENCES.darkPaletteId);
export const activePresetId = activeDarkPaletteId;
export const activeRadiusPx = signal<RadiusPresetPx>(DEFAULT_THEME_PREFERENCES.radiusPx);
export const playerForceDark = signal<boolean>(DEFAULT_THEME_PREFERENCES.playerForceDark);
export const reduceAppMotion = signal<boolean>(DEFAULT_THEME_PREFERENCES.reduceMotion);
export const uiFontFamily = signal<string | null>(DEFAULT_THEME_PREFERENCES.uiFontFamily);
export const monoFontFamily = signal<string | null>(DEFAULT_THEME_PREFERENCES.monoFontFamily);
export const fontScalePreference = signal<FontScalePreference>(DEFAULT_THEME_PREFERENCES.fontScale);
export const customThemePresets = signal<ThemePreset[]>([]);

export function allThemePresets(): ThemePreset[] {
  return [...BUILTIN_THEME_PRESETS, ...customThemePresets()];
}

export function activeRadiusScale() {
  return computeRadiusScale(activeRadiusPx());
}

function normalizeFontFamily(family: string | null | undefined): string | null {
  if (typeof family !== "string") return null;
  const trimmed = family.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function applyCurrentTheme(): void {
  const custom = customThemePresets();
  const lightPreset = findThemePreset(activeLightPaletteId(), custom);
  const darkPreset = findThemePreset(activeDarkPaletteId(), custom);
  setColorScheme(appearanceMode());
  setTheme(
    buildCompositeNshTheme(lightPreset, darkPreset, activeRadiusPx(), {
      uiFontFamily: uiFontFamily(),
      monoFontFamily: monoFontFamily(),
    }),
  );
  setFontScale(fontScalePreference());
}

export function setAppearancePreference(mode: AppearanceMode): void {
  appearanceMode.set(mode);
  applyCurrentTheme();
}

export function setLightPalettePreference(presetId: string): void {
  activeLightPaletteId.set(presetId);
  applyCurrentTheme();
}

export function setDarkPalettePreference(presetId: string): void {
  activeDarkPaletteId.set(presetId);
  applyCurrentTheme();
}

export function setThemePresetPreference(presetId: string): void {
  activeLightPaletteId.set(presetId);
  activeDarkPaletteId.set(presetId);
  applyCurrentTheme();
}

export function setRadiusPreference(px: RadiusPresetPx): void {
  activeRadiusPx.set(px);
  applyCurrentTheme();
}

export function setUiFontFamilyPreference(family: string | null): void {
  uiFontFamily.set(normalizeFontFamily(family));
  applyCurrentTheme();
}

export function setMonoFontFamilyPreference(family: string | null): void {
  monoFontFamily.set(normalizeFontFamily(family));
  applyCurrentTheme();
}

export function setFontScalePreference(scale: FontScalePreference): void {
  fontScalePreference.set(scale);
  applyCurrentTheme();
}

export function loadCustomThemesFromJsonList(jsonStrings: readonly string[]): number {
  const loaded: ThemePreset[] = [];
  for (const raw of jsonStrings) {
    try {
      loaded.push(parseCustomThemeJson(raw));
    } catch {
      // Ignore invalid theme files in user directory so startup never crashes
    }
  }
  customThemePresets.set(loaded);
  return loaded.length;
}

export function hydrateThemePreferences(prefs: Partial<ThemePreferences> | null | undefined): void {
  if (prefs?.appearance === "dark" || prefs?.appearance === "light" || prefs?.appearance === "system") {
    appearanceMode.set(prefs.appearance);
  }
  const legacyPreset =
    typeof prefs?.presetId === "string" && prefs.presetId.trim() ? prefs.presetId.trim() : null;
  const rawLightId =
    typeof prefs?.lightPaletteId === "string" && prefs.lightPaletteId.trim()
      ? prefs.lightPaletteId.trim()
      : (legacyPreset ?? DEFAULT_THEME_PREFERENCES.lightPaletteId);
  const lightId =
    rawLightId === "catppuccin-macchiato" || rawLightId === "catppuccin-frappe"
      ? "catppuccin"
      : rawLightId;
  const darkId =
    typeof prefs?.darkPaletteId === "string" && prefs.darkPaletteId.trim()
      ? prefs.darkPaletteId.trim()
      : (legacyPreset ?? DEFAULT_THEME_PREFERENCES.darkPaletteId);
  activeLightPaletteId.set(lightId);
  activeDarkPaletteId.set(darkId);

  if (
    prefs?.radiusPx === 0 ||
    prefs?.radiusPx === 4 ||
    prefs?.radiusPx === 8 ||
    prefs?.radiusPx === 12 ||
    prefs?.radiusPx === 16
  ) {
    activeRadiusPx.set(prefs.radiusPx);
  }
  reduceAppMotion.set(prefs?.reduceMotion === true);
  if (typeof prefs?.playerForceDark === "boolean") {
    playerForceDark.set(prefs.playerForceDark);
  }
  uiFontFamily.set(normalizeFontFamily(prefs?.uiFontFamily));
  monoFontFamily.set(normalizeFontFamily(prefs?.monoFontFamily));
  fontScalePreference.set(isValidFontScale(prefs?.fontScale) ? prefs.fontScale : "system");
  applyCurrentTheme();
}

export function snapshotThemePreferences(): ThemePreferences {
  return {
    appearance: appearanceMode(),
    presetId: activeDarkPaletteId(),
    lightPaletteId: activeLightPaletteId(),
    darkPaletteId: activeDarkPaletteId(),
    radiusPx: activeRadiusPx(),
    playerForceDark: playerForceDark(),
    reduceMotion: reduceAppMotion(),
    uiFontFamily: uiFontFamily(),
    monoFontFamily: monoFontFamily(),
    fontScale: fontScalePreference(),
  };
}
