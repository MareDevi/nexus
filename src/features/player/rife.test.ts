import { expect, test } from "nsh/test";
import { parseRifeCapabilities, shouldWarnRifeHeavyShader } from "./rife";

test("parseRifeCapabilities validates host VapourSynth, vsrife, and TensorRT state", () => {
  const caps = parseRifeCapabilities(
    JSON.stringify({
      mpvVapourSynthSupported: true,
      vsrifeAvailable: true,
      trtAvailable: true,
      trtCacheDir: "/home/user/.local/share/nexus/rife/trt_cache",
      trtCachedEngines: 2,
    }),
  );
  expect(caps.mpvVapourSynthSupported).toBe(true);
  expect(caps.vsrifeAvailable).toBe(true);
  expect(caps.trtAvailable).toBe(true);
  expect(caps.trtCacheDir).toBe("/home/user/.local/share/nexus/rife/trt_cache");
  expect(caps.trtCachedEngines).toBe(2);

  const invalid = parseRifeCapabilities("{broken");
  expect(invalid.mpvVapourSynthSupported).toBe(false);
  expect(invalid.vsrifeAvailable).toBe(false);
  expect(invalid.trtAvailable).toBe(false);
});

test("shouldWarnRifeHeavyShader flags heavy neural shaders only when RIFE is enabled", () => {
  expect(shouldWarnRifeHeavyShader(false, ["ArtCNN_C4F32.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["CfL_Prediction.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["ArtCNN_C4F32.glsl", "SSimDownscaler.glsl"])).toBe(true);
  expect(shouldWarnRifeHeavyShader(true, ["FSRCNNX_x2_16-0-4-1.glsl"])).toBe(true);
});
