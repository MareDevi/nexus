import { effect, lifecycle, Shader, signal, View } from "nsh";
import { CoverPalette } from "nexus-native";
import {
  buildMusicGradientMeshWgsl,
  canRenderMotionShader,
  musicMeshShaderConfig,
  type MusicMeshColor,
} from "../../theme/shaders";

const MAX_PALETTE_CACHE_ENTRIES = 32;
const paletteCache = new Map<string, readonly MusicMeshColor[]>();

function readPaletteCache(key: string): readonly MusicMeshColor[] | null {
  const hit = paletteCache.get(key);
  if (!hit) return null;
  paletteCache.delete(key);
  paletteCache.set(key, hit);
  return hit;
}

function writePaletteCache(key: string, colors: readonly MusicMeshColor[]): void {
  paletteCache.delete(key);
  paletteCache.set(key, colors);
  while (paletteCache.size > MAX_PALETTE_CACHE_ENTRIES) {
    const oldest = paletteCache.keys().next().value;
    if (oldest === undefined) break;
    paletteCache.delete(oldest);
  }
}

function clampChannel(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : 0;
}

function parseCoverPalette(raw: string): readonly MusicMeshColor[] | null {
  try {
    const parsed = JSON.parse(raw) as { ok?: unknown; colors?: unknown } | null;
    if (!parsed || parsed.ok !== true || !Array.isArray(parsed.colors) || parsed.colors.length < 4) {
      return null;
    }
    const colors: MusicMeshColor[] = [];
    for (let index = 0; index < 4; index++) {
      const entry = parsed.colors[index];
      if (!Array.isArray(entry) || entry.length < 3) return null;
      colors.push([
        clampChannel(entry[0]),
        clampChannel(entry[1]),
        clampChannel(entry[2]),
      ]);
    }
    return colors;
  } catch {
    return null;
  }
}

export interface MusicMeshBackdropProps {
  coverUrl?: string | null;
  headers?: Record<string, string>;
}

export function MusicMeshBackdrop(props: MusicMeshBackdropProps) {
  const palette = signal<readonly MusicMeshColor[] | null>(null);
  const failed = signal(false);
  let requestSeq = 0;
  let lastKey = "";

  effect(() => {
    const url = props.coverUrl?.trim() ?? "";
    const headersJson = JSON.stringify(props.headers ?? {});
    const key = url ? `${url}\n${headersJson}` : "";
    if (key === lastKey) return;
    lastKey = key;
    const seq = ++requestSeq;
    if (!url) {
      palette.set(null);
      return;
    }
    const cached = readPaletteCache(key);
    if (cached) {
      palette.set(cached);
      return;
    }
    palette.set(null);
    void CoverPalette.extract(url, headersJson)
      .then((raw) => {
        if (seq !== requestSeq) return;
        const colors = parseCoverPalette(raw);
        if (!colors) return;
        writePaletteCache(key, colors);
        palette.set(colors);
      })
      .catch(() => {});
  });

  return (
    <>
      <View
        class="inset-0 bg-background"
        style={{ position: "absolute", pointerEvents: "none" }}
      />
      {canRenderMotionShader() && !failed() ? (
        <Shader
          class="inset-0"
          source={buildMusicGradientMeshWgsl(palette())}
          paused={lifecycle() !== "active"}
          frameRate={musicMeshShaderConfig.frameRate}
          renderScale={musicMeshShaderConfig.renderScale}
          onError={() => failed.set(true)}
          style={{ position: "absolute", pointerEvents: "none" }}
        />
      ) : null}
    </>
  );
}
