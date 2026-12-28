import type { FetchLike } from "../../../lib/http";
import type { WorkMetadata } from "../../../sources/catalog";
import type { DanmakuComment, DanmakuMode } from "./parser";

const DANDANPLAY_API_BASE = "https://api.dandanplay.net/api/v2";

export interface DanDanPlayMatchCandidate {
  episodeId: number;
  animeId: number;
  animeTitle: string;
  episodeTitle: string;
}

function mapDanDanMode(code: number): DanmakuMode {
  if (code === 5) return "top";
  if (code === 4) return "bottom";
  return "scroll";
}

export function buildMatchFileName(item: WorkMetadata): string {
  if (item.Type === "Episode" && item.SeriesName) {
    const ep = item.IndexNumber ? ` E${String(item.IndexNumber).padStart(2, "0")}` : "";
    const season = item.ParentIndexNumber ? ` S${String(item.ParentIndexNumber).padStart(2, "0")}` : "";
    return `${item.SeriesName}${season}${ep} ${item.Name}`.trim();
  }
  return item.OriginalTitle?.trim() || item.Name;
}

/** Matches a work by metadata (title + episode + duration) via DanDanPlay `/api/v2/match`. */
export async function matchDanDanPlayEpisode(
  item: WorkMetadata,
  durationSeconds: number,
  fetcher: FetchLike = fetch,
): Promise<DanDanPlayMatchCandidate | null> {
  const fileName = buildMatchFileName(item);
  if (!fileName) return null;
  const res = await fetcher(`${DANDANPLAY_API_BASE}/match`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fileName,
      fileHash: "00000000000000000000000000000000",
      fileSize: 0,
      videoDuration: Math.max(0, Math.round(durationSeconds)),
      matchMode: "fileNameOnly",
    }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    isMatched?: boolean;
    matches?: Array<{
      episodeId?: number;
      animeId?: number;
      animeTitle?: string;
      episodeTitle?: string;
    }>;
  };
  const first = data.matches?.[0];
  if (!first?.episodeId) return null;
  return {
    episodeId: first.episodeId,
    animeId: first.animeId ?? 0,
    animeTitle: first.animeTitle ?? fileName,
    episodeTitle: first.episodeTitle ?? "",
  };
}

/** Searches DanDanPlay episodes by anime keyword for manual re-binding. */
export async function searchDanDanPlayEpisodes(
  animeQuery: string,
  episodeNumber?: number,
  fetcher: FetchLike = fetch,
): Promise<DanDanPlayMatchCandidate[]> {
  const trimmed = animeQuery.trim();
  if (!trimmed) return [];
  const params = new URLSearchParams({ anime: trimmed });
  if (typeof episodeNumber === "number" && episodeNumber > 0) {
    params.set("episode", String(episodeNumber));
  }
  const res = await fetcher(`${DANDANPLAY_API_BASE}/search/episodes?${params.toString()}`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    animes?: Array<{
      animeId?: number;
      animeTitle?: string;
      episodes?: Array<{ episodeId?: number; episodeTitle?: string }>;
    }>;
  };
  const out: DanDanPlayMatchCandidate[] = [];
  for (const anime of data.animes ?? []) {
    for (const ep of anime.episodes ?? []) {
      if (!ep.episodeId) continue;
      out.push({
        episodeId: ep.episodeId,
        animeId: anime.animeId ?? 0,
        animeTitle: anime.animeTitle ?? trimmed,
        episodeTitle: ep.episodeTitle ?? "",
      });
    }
  }
  return out.slice(0, 20);
}

/** Fetches comments for a DanDanPlay episodeId (`withRelated=true`). */
export async function fetchDanDanPlayComments(
  episodeId: number,
  offsetSeconds = 0,
  fetcher: FetchLike = fetch,
): Promise<DanmakuComment[]> {
  if (!Number.isFinite(episodeId) || episodeId <= 0) return [];
  const res = await fetcher(
    `${DANDANPLAY_API_BASE}/comment/${episodeId}?withRelated=true`,
    { method: "GET", headers: { Accept: "application/json" } },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as {
    comments?: Array<{ p?: string; m?: string }>;
  };
  const out: DanmakuComment[] = [];
  for (const row of data.comments ?? []) {
    const text = row.m?.replace(/[\r\n]+/g, " ").trim();
    if (!text || !row.p) continue;
    const parts = row.p.split(",");
    const time = Number(parts[0]) + offsetSeconds;
    if (!Number.isFinite(time) || time < 0) continue;
    const modeCode = Number(parts[1] ?? 1);
    const color = Number(parts[2] ?? 0xffffff);
    out.push({
      time,
      mode: mapDanDanMode(modeCode),
      color: Number.isFinite(color) ? (color & 0xffffff) : 0xffffff,
      fontSize: 24,
      text,
    });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}
