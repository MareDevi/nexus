import { shadersAvailable } from "nsh";
import { frameRates, reducedMotion } from "./motion";

export const ambientShaderConfig = {
  frameRate: frameRates.ambient,
  renderScale: 0.5,
} as const;

export const shimmerShaderConfig = {
  frameRate: frameRates.ambient,
  renderScale: 0.5,
} as const;

export function canRenderMotionShader(): boolean {
  return shadersAvailable() && !reducedMotion();
}

export const AMBIENT_GLOW_WGSL = `
fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time * 0.22;
  let cx1 = 0.28 + 0.14 * sin(t);
  let cy1 = 0.84 + 0.06 * cos(t * 0.7);
  let d1 = distance(uv, vec2f(cx1, cy1));
  let glow1 = exp(-d1 * d1 * 6.5);

  let cx2 = 0.72 + 0.12 * cos(t * 0.85);
  let cy2 = 0.78 + 0.05 * sin(t * 0.6);
  let d2 = distance(uv, vec2f(cx2, cy2));
  let glow2 = exp(-d2 * d2 * 7.5);

  let bottomFade = smoothstep(0.32, 0.92, uv.y) * (1.0 - smoothstep(0.94, 1.0, uv.y));
  let col1 = vec3f(0.36, 0.52, 0.92);
  let col2 = vec3f(0.62, 0.38, 0.84);
  let color = col1 * glow1 + col2 * glow2;
  let alpha = clamp((glow1 * 0.11 + glow2 * 0.09) * bottomFade, 0.0, 0.16);
  return vec4f(color, alpha);
}
`;

export const SKELETON_SHIMMER_WGSL = `
fn shade(uv: vec2f) -> vec4f {
  let sweep = fract(nsh.time * 0.45) * 2.2 - 0.6;
  let diag = uv.x * 0.85 + uv.y * 0.15;
  let delta = (diag - sweep) * 4.5;
  let band = exp(-delta * delta);
  let alpha = clamp(band * 0.075, 0.0, 0.09);
  return vec4f(1.0, 1.0, 1.0, alpha);
}
`;
