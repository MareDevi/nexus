import { expect, test } from "nsh/test";
import {
  BUILTIN_SHADERS,
  BUILTIN_SHADER_MAP,
  BUILTIN_SHADER_PRESETS,
  clonePresetToCustom,
  defaultShaderPreferences,
  detectPipelineWarnings,
  findPresetByShortcut,
  resolveActiveShaderPreset,
  resolveAllShaderPresets,
  sanitizeShaderPreferences,
  validateShaderShortcut,
} from "./shaders";
import {
  hydratePlaybackPreferences,
  playbackShaders,
  snapshotPlaybackPreferences,
} from "./preferences";

test("BUILTIN_SHADERS covers all 49 bundled shader files and every preset references valid shaders", () => {
  expect(BUILTIN_SHADERS.length).toBe(49);
  expect(BUILTIN_SHADER_MAP.size).toBe(49);
  expect(BUILTIN_SHADER_PRESETS.length).toBe(8);

  for (const preset of BUILTIN_SHADER_PRESETS) {
    for (const shaderId of preset.shaders) {
      expect(BUILTIN_SHADER_MAP.has(shaderId)).toBe(true);
    }
  }
});

test("defaultShaderPreferences starts at off and falls back cleanly on missing activePresetId", () => {
  const defaults = defaultShaderPreferences();
  expect(defaults.activePresetId).toBe("off");
  expect(resolveActiveShaderPreset(defaults).id).toBe("off");
  expect(resolveActiveShaderPreset(defaults).shaders).toEqual([]);

  const sanitized = sanitizeShaderPreferences({
    activePresetId: "deleted-custom-id",
    builtinShortcuts: { "anime-hq": "Alt+4", "unknown-id": "Alt+9" },
    customPresets: [
      {
        id: "custom-1",
        name: "My Mix",
        shaders: ["ArtCNN_C4F16.glsl", "../evil.glsl", "SSimDownscaler.glsl"],
        shortcut: "Ctrl+8",
      },
    ],
  });
  expect(sanitized.activePresetId).toBe("off");
  expect(sanitized.builtinShortcuts).toEqual({ "anime-hq": "Alt+4" });
  expect(sanitized.customPresets).toEqual([
    {
      id: "custom-1",
      name: "My Mix",
      shaders: ["ArtCNN_C4F16.glsl", "SSimDownscaler.glsl"],
      shortcut: "Ctrl+8",
    },
  ]);
});

test("findPresetByShortcut resolves default, overridden, unbound, and custom shortcuts", () => {
  const prefs = sanitizeShaderPreferences({
    activePresetId: "off",
    builtinShortcuts: { "default-ravu": "", "anime-hq": "Alt+4" },
    customPresets: [
      {
        id: "custom-1",
        name: "Sharpened",
        shaders: ["adaptive-sharpen.glsl"],
        shortcut: "Ctrl+8",
      },
    ],
  });

  expect(findPresetByShortcut("Ctrl+0", prefs)?.id).toBe("off");
  expect(findPresetByShortcut("Ctrl+1", prefs)).toBeNull();
  expect(findPresetByShortcut("alt+4", prefs)?.id).toBe("anime-hq");
  expect(findPresetByShortcut("Ctrl+8", prefs)?.id).toBe("custom-1");
});

test("validateShaderShortcut rejects player keys, global app keys, and duplicate presets", () => {
  const prefs = defaultShaderPreferences();
  const all = resolveAllShaderPresets(prefs);

  expect(validateShaderShortcut("", "anime-hq", all)).toEqual({ ok: true });
  expect(validateShaderShortcut("Ctrl+8", "anime-hq", all)).toEqual({ ok: true });
  expect(validateShaderShortcut("Ctrl+4", "anime-hq", all)).toEqual({ ok: true });
  expect(validateShaderShortcut("f", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("k", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("K", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("SPACE", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("Shift+SPACE", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("Shift+LEFT", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("Shift+F", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-player",
  });
  expect(validateShaderShortcut("Ctrl+K", "anime-hq", all)).toEqual({
    ok: false,
    reason: "reserved-app",
  });
  const dup = validateShaderShortcut("Ctrl+1", "anime-hq", all);
  expect(dup.ok).toBe(false);
  if (!dup.ok) {
    expect(dup.reason).toBe("duplicate-preset");
    expect(dup.conflictPresetId).toBe("default-ravu");
  }
});

test("detectPipelineWarnings flags duplicates, multiple general luma upscalers, and multiple chroma upscalers without false positives on Anime4K", () => {
  const anime4kA = BUILTIN_SHADER_PRESETS.find((p) => p.id === "anime4k-a-hq")!;
  expect(detectPipelineWarnings(anime4kA.shaders)).toEqual([]);

  const warnings = detectPipelineWarnings([
    "ravu-zoom-ar-r3.hook",
    "FSRCNNX_x2_16-0-4-1.glsl",
    "CfL_Prediction.glsl",
    "CfL_Prediction_Lite.glsl",
    "SSimDownscaler.glsl",
    "SSimDownscaler.glsl",
  ]);
  const codes = warnings.map((w) => w.code).sort();
  expect(codes).toEqual([
    "duplicate-shader",
    "multiple-chroma-upscalers",
    "multiple-luma-upscalers",
  ]);
});

test("clonePresetToCustom creates unique ids and names without copying shortcuts", () => {
  const all = resolveAllShaderPresets(defaultShaderPreferences());
  const source = all.find((p) => p.id === "anime-hq")!;
  const first = clonePresetToCustom(source, [], "Copy");
  expect(first.id).toBe("custom-1");
  expect(first.shaders).toEqual(source.shaders);
  expect(first.shortcut).toBeUndefined();

  const second = clonePresetToCustom(source, [first], "Copy");
  expect(second.id).toBe("custom-2");
  expect(second.name).not.toBe(first.name);
});

test("hydratePlaybackPreferences preserves backward compatibility when shaders is omitted", () => {
  hydratePlaybackPreferences({ hwdec: "nvdec", mpvConfigDir: "" });
  expect(playbackShaders().activePresetId).toBe("off");
  expect(snapshotPlaybackPreferences().shaders).toBeUndefined();

  hydratePlaybackPreferences({
    shaders: {
      activePresetId: "anime-hq",
      builtinShortcuts: {},
      customPresets: [],
    },
  });
  expect(snapshotPlaybackPreferences().shaders?.activePresetId).toBe("anime-hq");
  hydratePlaybackPreferences(null);
});
