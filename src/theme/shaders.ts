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

export const musicMeshShaderConfig = {
  frameRate: 30,
  renderScale: 0.35,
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

export type MusicMeshColor = readonly [number, number, number];

const MUSIC_MESH_FALLBACK_COLORS: readonly MusicMeshColor[] = [
  [0.32, 0.24, 0.17],
  [0.17, 0.15, 0.14],
  [0.25, 0.19, 0.26],
  [0.11, 0.16, 0.22],
];

function clampChannel(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function wgslColor(color: MusicMeshColor): string {
  return `vec3f(${clampChannel(color[0]).toFixed(3)}, ${clampChannel(color[1]).toFixed(3)}, ${clampChannel(color[2]).toFixed(3)})`;
}

function pickMusicMeshColor(colors: readonly MusicMeshColor[] | null | undefined, index: number): MusicMeshColor {
  const candidate = colors?.[index];
  if (candidate && candidate.length >= 3) return candidate;
  return MUSIC_MESH_FALLBACK_COLORS[index] ?? MUSIC_MESH_FALLBACK_COLORS[0];
}

/**
 * Builds the album-cover gradient mesh shader with the four palette colors embedded as WGSL
 * constants (no uniform binding assumptions). Colors are clamped and blended over a dark base
 * that fades the right half so white lyrics stay readable.
 */
export function buildMusicGradientMeshWgsl(colors?: readonly MusicMeshColor[] | null): string {
  const c0 = wgslColor(pickMusicMeshColor(colors, 0));
  const c1 = wgslColor(pickMusicMeshColor(colors, 1));
  const c2 = wgslColor(pickMusicMeshColor(colors, 2));
  const c3 = wgslColor(pickMusicMeshColor(colors, 3));
  return `
fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time * 0.55;
  let base = vec3f(0.055, 0.058, 0.072);
  let c0 = clamp(${c0} * 1.55, vec3f(0.0), vec3f(0.72));
  let c1 = clamp(${c1} * 1.55, vec3f(0.0), vec3f(0.68));
  let c2 = clamp(${c2} * 1.55, vec3f(0.0), vec3f(0.70));
  let c3 = clamp(${c3} * 1.55, vec3f(0.0), vec3f(0.65));

  let warpX = 0.14 * sin(uv.y * 3.8 + t * 1.15) + 0.08 * cos(uv.x * 3.1 - t * 0.85 + uv.y * 2.2);
  let warpY = 0.13 * cos(uv.x * 3.5 - t * 0.95) + 0.08 * sin(uv.y * 2.9 + t * 0.78 + uv.x * 2.0);
  let p = uv + vec2f(warpX, warpY);

  let p0 = vec2f(0.35 + 0.28 * sin(t * 0.92 + 0.2), 0.38 + 0.24 * cos(t * 0.74 + 0.4));
  let p1 = vec2f(0.65 + 0.26 * cos(t * 0.78 + 1.5), 0.34 + 0.26 * sin(t * 0.86 + 0.9));
  let p2 = vec2f(0.38 + 0.26 * cos(t * 0.68 + 2.3), 0.68 + 0.22 * sin(t * 0.82 + 1.7));
  let p3 = vec2f(0.66 + 0.24 * sin(t * 0.62 + 3.4), 0.66 + 0.24 * cos(t * 0.72 + 2.6));

  let d0 = distance(p, p0);
  let d1 = distance(p, p1);
  let d2 = distance(p, p2);
  let d3 = distance(p, p3);

  let w0 = exp(-d0 * d0 * 4.2);
  let w1 = exp(-d1 * d1 * 4.8);
  let w2 = exp(-d2 * d2 * 4.4);
  let w3 = exp(-d3 * d3 * 5.0);
  let energy = w0 + w1 + w2 + w3;
  let mesh = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / max(energy, 0.85);

  let breath = 0.90 + 0.10 * sin(t * 0.65);
  let blendAmount = smoothstep(0.05, 0.95, energy) * 0.92 * breath;

  let centered = uv * 2.0 - vec2f(1.0, 1.0);
  let vignette = 1.0 - 0.22 * dot(centered, centered);
  var color = mix(base, mesh, blendAmount * clamp(vignette, 0.55, 1.0));

  let grain = (fract(sin(dot(uv, vec2f(12.9898, 78.233))) * 43758.5453) - 0.5) * 0.010;
  color = clamp(color + vec3f(grain), vec3f(0.0), vec3f(1.0));
  return vec4f(color, 1.0);
}
`;
}

export const MUSIC_GRADIENT_MESH_WGSL = buildMusicGradientMeshWgsl();
