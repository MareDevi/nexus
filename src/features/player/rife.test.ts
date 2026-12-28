import { expect, test } from "nsh/test";
import { parseRifeCapabilities, shouldWarnRifeHeavyShader } from "./rife";

test("parseRifeCapabilities validates host VapourSynth and vs-rife-vulkan plugin state", () => {
  const caps = parseRifeCapabilities(
    JSON.stringify({
      mpvVapourSynthSupported: true,
      rifePluginAvailable: true,
      rifeDataDir: "/home/user/.local/share/nexus/rife",
    }),
  );
  expect(caps.mpvVapourSynthSupported).toBe(true);
  expect(caps.rifePluginAvailable).toBe(true);
  expect(caps.rifeDataDir).toBe("/home/user/.local/share/nexus/rife");

  const invalid = parseRifeCapabilities("{broken");
  expect(invalid.mpvVapourSynthSupported).toBe(false);
  expect(invalid.rifePluginAvailable).toBe(false);
});

test("shouldWarnRifeHeavyShader flags heavy neural shaders only when RIFE is enabled", () => {
  expect(shouldWarnRifeHeavyShader(false, ["ArtCNN_C4F32.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["CfL_Prediction.glsl"])).toBe(false);
  expect(shouldWarnRifeHeavyShader(true, ["ArtCNN_C4F32.glsl", "SSimDownscaler.glsl"])).toBe(true);
  expect(shouldWarnRifeHeavyShader(true, ["FSRCNNX_x2_16-0-4-1.glsl"])).toBe(true);
});
