import { expect, test } from "nsh/test";
import { parseRifeCapabilities, shouldWarnRifeHeavyShader } from "./rife";

test("parseRifeCapabilities validates host VapourSynth support and vs-mlrt backends", () => {
  const caps = parseRifeCapabilities(
    JSON.stringify({
      mpvVapourSynthSupported: true,
      vsmlrtAvailable: true,
      availableBackends: ["vs-rife-vulkan", "vsncnn-vk", "vstrt", "unknown-backend"],
      rifeDataDir: "/home/user/.local/share/nexus/rife",
      modelsDir: "/home/user/.local/share/nexus/rife/models",
      detectedModels: ["rife_v4.25_lite.onnx"],
    }),
  );
  expect(caps.mpvVapourSynthSupported).toBe(true);
  expect(caps.vsmlrtAvailable).toBe(true);
  expect(caps.availableBackends).toEqual(["vs-rife-vulkan", "vsncnn-vk", "vstrt"]);
  expect(caps.detectedModels).toEqual(["rife_v4.25_lite.onnx"]);

  const invalid = parseRifeCapabilities("{broken");
  expect(invalid.mpvVapourSynthSupported).toBe(false);
  expect(invalid.availableBackends).toEqual([]);
});

test("shouldWarnRifeHeavyShader flags heavy neural shaders only when RIFE is enabled", () => {
  expect(shouldWarnRifeHeavyShader(false, ["ArtCNN_C4F32.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["CfL_Prediction.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["ArtCNN_C4F32.glsl", "SSimDownscaler.glsl"])).toBe(true);
  expect(shouldWarnRifeHeavyShader(true, ["FSRCNNX_x2_16-0-4-1.glsl"])).toBe(true);
});
