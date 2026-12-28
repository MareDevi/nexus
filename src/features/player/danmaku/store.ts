import { signal } from "nsh";
import type { WorkMetadata } from "../../../sources/catalog";
import {
  fetchDanDanPlayComments,
  matchDanDanPlayEpisode,
  searchDanDanPlayEpisodes,
  type DanDanPlayMatchCandidate,
} from "./dandanplay";
import type { DanmakuComment } from "./parser";

export interface DanmakuPreferences {
  enabled: boolean;
  opacity: number;
  fontScale: number;
  areaRatio: number;
  speedPxPerSec: number;
  maxOnScreen: number;
  blockedKeywords: string[];
}

export const DEFAULT_DANMAKU_PREFS: DanmakuPreferences = {
  enabled: true,
  opacity: 0.88,
  fontScale: 1.0,
  areaRatio: 0.5,
  speedPxPerSec: 220,
  maxOnScreen: 80,
  blockedKeywords: [],
};

export const danmakuPrefs = signal<DanmakuPreferences>({ ...DEFAULT_DANMAKU_PREFS });
export const danmakuComments = signal<DanmakuComment[]>([]);
export const danmakuMatchedTitle = signal<string | null>(null);
export const danmakuLoading = signal<boolean>(false);

const boundEpisodeCache = new Map<string, { episodeId: number; label: string }>();
let loadGeneration = 0;

export function updateDanmakuPrefs(patch: Partial<DanmakuPreferences>): void {
  danmakuPrefs.set({ ...danmakuPrefs(), ...patch });
}

export function clearDanmakuSession(): void {
  loadGeneration++;
  danmakuComments.set([]);
  danmakuMatchedTitle.set(null);
  danmakuLoading.set(false);
}

export async function loadDanmakuForWork(
  sourceId: string,
  item: WorkMetadata,
  durationSeconds: number,
): Promise<number> {
  const gen = ++loadGeneration;
  danmakuComments.set([]);
  danmakuMatchedTitle.set(null);
  if (!danmakuPrefs().enabled) return 0;

  danmakuLoading.set(true);
  const cacheKey = `${sourceId}:${item.Id}`;
  try {
    let episodeId: number | null = null;
    let label: string | null = null;
    const cached = boundEpisodeCache.get(cacheKey);
    if (cached) {
      episodeId = cached.episodeId;
      label = cached.label;
    } else {
      const matched = await matchDanDanPlayEpisode(item, durationSeconds).catch(() => null);
      if (gen !== loadGeneration) return 0;
      if (matched) {
        episodeId = matched.episodeId;
        label = matched.episodeTitle
          ? `${matched.animeTitle} · ${matched.episodeTitle}`
          : matched.animeTitle;
        boundEpisodeCache.set(cacheKey, { episodeId, label });
      }
    }
    if (!episodeId) return 0;
    const comments = await fetchDanDanPlayComments(episodeId).catch(() => []);
    if (gen !== loadGeneration) return 0;
    danmakuComments.set(comments);
    danmakuMatchedTitle.set(label);
    return comments.length;
  } finally {
    if (gen === loadGeneration) danmakuLoading.set(false);
  }
}

export async function bindAndLoadDanmakuEpisode(
  sourceId: string,
  itemId: string,
  candidate: DanDanPlayMatchCandidate,
): Promise<number> {
  const gen = ++loadGeneration;
  const label = candidate.episodeTitle
    ? `${candidate.animeTitle} · ${candidate.episodeTitle}`
    : candidate.animeTitle;
  boundEpisodeCache.set(`${sourceId}:${itemId}`, { episodeId: candidate.episodeId, label });
  danmakuLoading.set(true);
  try {
    const comments = await fetchDanDanPlayComments(candidate.episodeId).catch(() => []);
    if (gen !== loadGeneration) return 0;
    danmakuComments.set(comments);
    danmakuMatchedTitle.set(label);
    return comments.length;
  } finally {
    if (gen === loadGeneration) danmakuLoading.set(false);
  }
}

export { searchDanDanPlayEpisodes };
