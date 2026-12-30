import { lifecycle, Shader, signal } from "nsh";
import {
  AMBIENT_GLOW_WGSL,
  ambientShaderConfig,
  canRenderMotionShader,
  shimmerShaderConfig,
  SKELETON_SHIMMER_WGSL,
} from "../theme/shaders";

export function AmbientGlow() {
  const failed = signal(false);

  return (
    <>
      {canRenderMotionShader() && !failed() ? (
        <Shader
          class="inset-0"
          source={AMBIENT_GLOW_WGSL}
          paused={lifecycle() !== "active"}
          frameRate={ambientShaderConfig.frameRate}
          renderScale={ambientShaderConfig.renderScale}
          onError={() => failed.set(true)}
          style={{ position: "absolute", pointerEvents: "none" }}
        />
      ) : null}
    </>
  );
}

export function ShimmerOverlay() {
  const failed = signal(false);

  return (
    <>
      {canRenderMotionShader() && !failed() ? (
        <Shader
          class="inset-0"
          source={SKELETON_SHIMMER_WGSL}
          paused={lifecycle() !== "active"}
          frameRate={shimmerShaderConfig.frameRate}
          renderScale={shimmerShaderConfig.renderScale}
          onError={() => failed.set(true)}
          style={{ position: "absolute", pointerEvents: "none" }}
        />
      ) : null}
    </>
  );
}
