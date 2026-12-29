export type DanmakuMode = "scroll" | "top" | "bottom";

export interface DanmakuComment {
  cid?: number;
  time: number;
  mode: DanmakuMode;
  color: number;
  fontSize: number;
  text: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function mapBilibiliMode(code: number): DanmakuMode {
  if (code === 5) return "top";
  if (code === 4) return "bottom";
  return "scroll";
}

/** Parses Bilibili / DanDanPlay XML danmaku (`<d p="time,mode,size,color,...">text</d>`). */
export function parseBilibiliXmlDanmaku(xml: string, offsetSeconds = 0): DanmakuComment[] {
  const out: DanmakuComment[] = [];
  const regex = /<d\s+p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const attr = match[1]?.split(",") ?? [];
    const rawText = decodeXmlEntities(match[2] ?? "").replace(/[\r\n]+/g, " ").trim();
    if (!rawText) continue;
    const time = Number(attr[0]) + offsetSeconds;
    if (!Number.isFinite(time) || time < 0) continue;
    const modeCode = Number(attr[1] ?? 1);
    const fontSize = Number(attr[2] ?? 24);
    const color = Number(attr[3] ?? 0xffffff);
    out.push({
      time,
      mode: mapBilibiliMode(modeCode),
      color: Number.isFinite(color) ? (color & 0xffffff) : 0xffffff,
      fontSize: Number.isFinite(fontSize) && fontSize >= 12 ? Math.min(64, fontSize) : 24,
      text: rawText,
    });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

function parseAssTimestamp(raw: string): number | null {
  const m = /^(\d+):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(raw.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const fracRaw = m[4] ?? "0";
  const frac = Number(fracRaw) / Math.pow(10, fracRaw.length);
  return h * 3600 + min * 60 + sec + frac;
}

/** Parses ASS subtitle `Dialogue:` lines into normalized danmaku comments. */
export function parseAssDanmaku(ass: string, offsetSeconds = 0): DanmakuComment[] {
  const out: DanmakuComment[] = [];
  for (const line of ass.split(/\r?\n/)) {
    if (!line.startsWith("Dialogue:")) continue;
    const rest = line.slice("Dialogue:".length).trim();
    const parts = rest.split(",");
    if (parts.length < 10) continue;
    const startSec = parseAssTimestamp(parts[1] ?? "");
    if (startSec === null) continue;
    const time = startSec + offsetSeconds;
    if (time < 0) continue;
    const rawPayload = parts.slice(9).join(",");

    let mode: DanmakuMode = "scroll";
    if (/\\an8/.test(rawPayload)) mode = "top";
    else if (/\\an2/.test(rawPayload)) mode = "bottom";

    let color = 0xffffff;
    const bgrMatch = /\\(?:1)?c&H([0-9A-Fa-f]{6})&?/.exec(rawPayload);
    if (bgrMatch?.[1]) {
      const bgr = bgrMatch[1];
      const b = parseInt(bgr.slice(0, 2), 16);
      const g = parseInt(bgr.slice(2, 4), 16);
      const r = parseInt(bgr.slice(4, 6), 16);
      color = (r << 16) | (g << 8) | b;
    }

    const text = rawPayload
      .replace(/\{[^}]*\}/g, "")
      .replace(/\\N/gi, " ")
      .trim();
    if (!text) continue;

    out.push({
      time,
      mode,
      color,
      fontSize: 24,
      text,
    });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}
