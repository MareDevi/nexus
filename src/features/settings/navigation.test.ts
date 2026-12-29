import { expect, test } from "nsh/test";
import {
  SETTINGS_CATEGORIES,
  categoryForSection,
  resolveInitialSettingsSection,
  sectionsForCategory,
} from "./navigation";

test("SETTINGS_CATEGORIES defines 5 primary categories and 14 focused sub-sections", () => {
  expect(SETTINGS_CATEGORIES.map((c) => c.id)).toEqual([
    "appearance",
    "general",
    "playback",
    "connect",
    "system",
  ]);
  const totalSections = SETTINGS_CATEGORIES.reduce((sum, c) => sum + c.sections.length, 0);
  expect(totalSections).toBe(14);
  expect(sectionsForCategory("playback").map((s) => s.id)).toEqual([
    "playback-behavior",
    "subtitle-kernel",
    "danmaku",
    "shaders",
    "rife",
  ]);
});

test("resolveInitialSettingsSection preserves legacy ids and defaults to theme-colors", () => {
  expect(resolveInitialSettingsSection(undefined)).toBe("theme-colors");
  expect(resolveInitialSettingsSection("appearance")).toBe("theme-colors");
  expect(resolveInitialSettingsSection("general")).toBe("language-motion");
  expect(resolveInitialSettingsSection("playback")).toBe("playback-behavior");
  expect(resolveInitialSettingsSection("diagnostics")).toBe("diagnostics");
  expect(resolveInitialSettingsSection("about")).toBe("about");
  expect(categoryForSection("diagnostics")).toBe("system");
  expect(categoryForSection("typography")).toBe("appearance");
});
