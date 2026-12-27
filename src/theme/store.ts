import { setColorScheme, setTheme, signal } from "nsh";
import {
  BUILTIN_THEME_PRESETS,
  DEFAULT_RADIUS_PX,
  buildNshTheme,
  computeRadiusScale,
  findThemePreset,
  parseCustomThemeJson,
  type AppearanceMode,
  type RadiusPresetPx,
  type ThemePreset,
} from "./presets";

export interface ThemePreferences {
  appearance: AppearanceMode;
  presetId: string;
  radiusPx: RadiusPresetPx;
  playerForceDark: boolean;
  reduceMotion: boolean;
}

export const DEFAULT_THEME_PREFERENCES: ThemePreferences = {
  appearance: "dark",
  presetId: "nexus-neutral",
  radiusPx: DEFAULT_RADIUS_PX,
  playerForceDark: true,
  reduceMotion: false,
};

export const appearanceMode = signal<AppearanceMode>(DEFAULT_THEME_PREFERENCES.appearance);
export const activePresetId = signal<string>(DEFAULT_THEME_PREFERENCES.presetId);
export const activeRadiusPx = signal<RadiusPresetPx>(DEFAULT_THEME_PREFERENCES.radiusPx);
export const playerForceDark = signal<boolean>(DEFAULT_THEME_PREFERENCES.playerForceDark);
export const reduceAppMotion = signal(DEFAULT_THEME_PREFERENCES.reduceMotion);
export const customThemePresets = signal<ThemePreset[]>([]);

export function allThemePresets(): ThemePreset[] {
  return [...BUILTIN_THEME_PRESETS, ...customThemePresets()];
}

export function activeRadiusScale() {
  return computeRadiusScale(activeRadiusPx());
}

export function applyCurrentTheme(): void {
  const preset = findThemePreset(activePresetId(), customThemePresets());
  setColorScheme(appearanceMode());
  setTheme(buildNshTheme(preset, activeRadiusPx()));
}

export function setAppearancePreference(mode: AppearanceMode): void {
  appearanceMode.set(mode);
  applyCurrentTheme();
}

export function setThemePresetPreference(presetId: string): void {
  activePresetId.set(presetId);
  applyCurrentTheme();
}

export function setRadiusPreference(px: RadiusPresetPx): void {
  activeRadiusPx.set(px);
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
  if (typeof prefs?.presetId === "string" && prefs.presetId.trim()) {
    activePresetId.set(prefs.presetId);
  }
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
  applyCurrentTheme();
}

export function snapshotThemePreferences(): ThemePreferences {
  return {
    appearance: appearanceMode(),
    presetId: activePresetId(),
    radiusPx: activeRadiusPx(),
    playerForceDark: playerForceDark(),
    reduceMotion: reduceAppMotion(),
  };
}
