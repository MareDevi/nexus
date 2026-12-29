import { t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import {
  BUILTIN_THEME_PRESETS,
  REQUIRED_SEMANTIC_TOKENS,
  buildCompositeNshTheme,
  buildNshTheme,
  computeRadiusScale,
  findThemePreset,
  parseCustomThemeJson,
} from "./presets";

test("computeRadiusScale derives unified xs/sm/md/lg/xl values from base px without collapsing buttons to pills", () => {
  expect(computeRadiusScale(0)).toEqual({ base: 0, xs: 0, sm: 0, md: 0, lg: 0, xl: 0 });
  expect(computeRadiusScale(4)).toEqual({ base: 4, xs: 2, sm: 2, md: 3, lg: 4, xl: 6 });
  expect(computeRadiusScale(8)).toEqual({ base: 8, xs: 3, sm: 4, md: 6, lg: 8, xl: 12 });
  expect(computeRadiusScale(12)).toEqual({ base: 12, xs: 4, sm: 6, md: 9, lg: 12, xl: 16 });
  expect(computeRadiusScale(16)).toEqual({ base: 16, xs: 4, sm: 6, md: 10, lg: 16, xl: 20 });
  expect(computeRadiusScale(-4)).toEqual({ base: 0, xs: 0, sm: 0, md: 0, lg: 0, xl: 0 });
});

test("all builtin theme presets satisfy required light and dark semantic tokens", () => {
  const ids = BUILTIN_THEME_PRESETS.map((p) => p.id);
  expect(ids).toContain("nexus-neutral");
  expect(ids).toContain("catppuccin");
  expect(ids).toContain("catppuccin-macchiato");
  expect(ids).toContain("catppuccin-frappe");
  expect(ids).toContain("nord");

  const lightIds = BUILTIN_THEME_PRESETS.filter((p) => p.supportsLight !== false).map((p) => p.id);
  const darkIds = BUILTIN_THEME_PRESETS.filter((p) => p.supportsDark !== false).map((p) => p.id);
  expect(lightIds).toEqual(["nexus-neutral", "catppuccin", "nord"]);
  expect(darkIds).toEqual([
    "nexus-neutral",
    "catppuccin",
    "catppuccin-macchiato",
    "catppuccin-frappe",
    "nord",
  ]);

  for (const preset of BUILTIN_THEME_PRESETS) {
    for (const token of REQUIRED_SEMANTIC_TOKENS) {
      expect(typeof preset.cssVars.light[token]).toBe("string");
      expect(typeof preset.cssVars.dark[token]).toBe("string");
    }
  }
});

test("buildNshTheme applies selected radius preset and derived radius steps without mutating preset", () => {
  const nord = findThemePreset("nord");
  const built = buildNshTheme(nord, 12);
  expect(built.cssVars.theme?.radius).toBe("12px");
  expect(built.cssVars.theme?.["radius-xs"]).toBe("4px");
  expect(built.cssVars.theme?.["radius-sm"]).toBe("6px");
  expect(built.cssVars.theme?.["radius-md"]).toBe("9px");
  expect(built.cssVars.theme?.["radius-lg"]).toBe("12px");
  expect(built.cssVars.theme?.["radius-xl"]).toBe("16px");
  expect(built.cssVars.dark?.background).toBe("#2e3440");
  expect(built.cssVars.light?.background).toBe("#eceff4");
});

test("buildCompositeNshTheme mixes independent light and dark palettes with custom font families", () => {
  const neutral = findThemePreset("nexus-neutral");
  const nord = findThemePreset("nord");
  const built = buildCompositeNshTheme(neutral, nord, 8, {
    uiFontFamily: "Inter",
    monoFontFamily: "JetBrains Mono",
  });
  expect(built.cssVars.light?.background).toBe("#fafafa");
  expect(built.cssVars.dark?.background).toBe("#2e3440");
  expect(built.cssVars.theme?.["font-sans"]).toBe('"Inter", sans-serif');
  expect(built.cssVars.theme?.["font-mono"]).toBe('"JetBrains Mono", monospace');
});

test("parseCustomThemeJson accepts valid theme and rejects incomplete tokens", () => {
  const valid = JSON.stringify({
    name: "Gruvbox Minimal",
    cssVars: {
      light: BUILTIN_THEME_PRESETS[0].cssVars.light,
      dark: BUILTIN_THEME_PRESETS[0].cssVars.dark,
    },
  });

  const parsed = parseCustomThemeJson(valid);
  expect(parsed.id).toBe("custom-gruvbox-minimal");
  expect(parsed.name).toBe("Gruvbox Minimal");

  expect(() => parseCustomThemeJson("{bad json")).toThrow(t("theme.invalidJson"));
  expect(() =>
    parseCustomThemeJson(
      JSON.stringify({
        name: "Broken",
        cssVars: { light: { background: "#fff" }, dark: { background: "#000" } },
      }),
    ),
  ).toThrow(t("theme.missingLightToken", { token: "foreground" }));

  const darkOnly = parseCustomThemeJson(
    JSON.stringify({
      name: "Midnight Only",
      cssVars: { dark: BUILTIN_THEME_PRESETS[0].cssVars.dark },
    }),
  );
  expect(darkOnly.supportsDark).toBe(true);
  expect(darkOnly.supportsLight).toBe(false);

  const lightOnly = parseCustomThemeJson(
    JSON.stringify({
      name: "Paper Only",
      cssVars: { light: BUILTIN_THEME_PRESETS[0].cssVars.light },
    }),
  );
  expect(lightOnly.supportsLight).toBe(true);
  expect(lightOnly.supportsDark).toBe(false);
});
