import { expect, test } from "nsh/test";
import {
  DEFAULT_THEME_PREFERENCES,
  activeDarkPaletteId,
  activeLightPaletteId,
  fontScalePreference,
  hydrateThemePreferences,
  monoFontFamily,
  setDarkPalettePreference,
  setFontScalePreference,
  setLightPalettePreference,
  setMonoFontFamilyPreference,
  setUiFontFamilyPreference,
  snapshotThemePreferences,
  uiFontFamily,
} from "./store";

test("hydrateThemePreferences migrates legacy presetId into independent light and dark palettes", () => {
  const prev = snapshotThemePreferences();
  try {
    hydrateThemePreferences({
      appearance: "system",
      presetId: "nord",
      radiusPx: 12,
    });
    expect(activeLightPaletteId()).toBe("nord");
    expect(activeDarkPaletteId()).toBe("nord");
    expect(fontScalePreference()).toBe("system");
    expect(uiFontFamily()).toBeNull();
    expect(monoFontFamily()).toBeNull();
  } finally {
    hydrateThemePreferences(prev);
  }
});

test("independent light/dark palettes, fonts, and font scale round-trip through snapshot", () => {
  const prev = snapshotThemePreferences();
  try {
    hydrateThemePreferences(DEFAULT_THEME_PREFERENCES);
    setLightPalettePreference("nexus-neutral");
    setDarkPalettePreference("catppuccin");
    setUiFontFamilyPreference("Inter");
    setMonoFontFamilyPreference("JetBrains Mono");
    setFontScalePreference(1.1);

    const snap = snapshotThemePreferences();
    expect(snap.lightPaletteId).toBe("nexus-neutral");
    expect(snap.darkPaletteId).toBe("catppuccin");
    expect(snap.uiFontFamily).toBe("Inter");
    expect(snap.monoFontFamily).toBe("JetBrains Mono");
    expect(snap.fontScale).toBe(1.1);
  } finally {
    hydrateThemePreferences(prev);
  }
});
