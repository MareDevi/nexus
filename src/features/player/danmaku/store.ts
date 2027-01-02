import { signal } from "nsh";
import { StateStore } from "nexus-native";
import { logger } from "../../../lib/logger";
import type { WorkMetadata } from "../../../sources/catalog";
import {
  fetchDanDanPlayCommentsDetailed,
  getDanmakuCredentialStatus,
  matchDanDanPlayEpisodeDetailed,
  searchDanDanPlayEpisodesDetailed,
  type DanDanPlayMatchCandidate,
  type DanmakuErrorKind,
  type DanmakuResult,
  type DanmakuTransport,
} from "./dandanplay";
import type { DanmakuComment } from "./parser";

export type DanmakuWorkItem = WorkMetadata & {
  PremiereDate?: string;
};

export interface DanmakuPreferences {
  enabled: boolean;
  opacity: number;
  fontScale: number;
  areaRatio: number;
  speedPxPerSec: number;
  maxOnScreen: number;
  blockedKeywords: string[];
  privacyAcknowledged: boolean;
}

export interface DanmakuManualBinding {
  episodeId: number;
  animeId: number;
  animeTitle: string;
  episodeTitle: string;
  updatedAt: number;
}

export interface DanmakuBoundEpisode {
  episodeId: number;
  label: string;
  isManual: boolean;
}

export type DanmakuSessionState =
  | { status: "idle" }
  | { status: "disabled" }
  | { status: "loading"; boundLabel?: string }
  | { status: "matched"; episodeId: number; label: string; count: number; isManual: boolean }
  | { status: "empty"; episodeId: number; label: string; isManual: boolean }
  | { status: "needs_confirmation"; candidates: DanDanPlayMatchCandidate[] }
  | { status: "unmatched" }
  | {
      status: "error";
      kind: DanmakuErrorKind;
      message: string;
      errorCode?: number | string;
      boundEpisode?: DanmakuBoundEpisode;
    };

export interface DanmakuLoadOptions {
  forceRefresh?: boolean;
  transport?: DanmakuTransport;
  now?: () => number;
  withRelated?: boolean;
  chConvert?: number;
  item?: DanmakuWorkItem;
  appIdentity?: string;
}

export const DEFAULT_DANMAKU_PREFS: DanmakuPreferences = {
  enabled: false,
  opacity: 0.88,
  fontScale: 1.0,
  areaRatio: 0.5,
  speedPxPerSec: 220,
  maxOnScreen: 80,
  blockedKeywords: [],
  privacyAcknowledged: false,
};

export const DANMAKU_PREFS_NS = "danmaku.prefs";
export const DANMAKU_BINDINGS_NS = "danmaku.bindings";
export const DANMAKU_OFFSETS_NS = "danmaku.offsets";

export const RECENT_PREMIERE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const RECENT_EPISODE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_COMMENT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_COMMENT_CACHE_ENTRIES = 24;

interface CommentCacheEntry {
  comments: DanmakuComment[];
  expiresAt: number;
}

interface ActiveWorkRef {
  sourceId: string;
  itemId: string;
}

export const danmakuPrefs = signal<DanmakuPreferences>({ ...DEFAULT_DANMAKU_PREFS });
export const danmakuComments = signal<DanmakuComment[]>([]);
export const danmakuMatchedTitle = signal<string | null>(null);
export const danmakuLoading = signal<boolean>(false);
export const danmakuOffsetSec = signal<number>(0);
export const danmakuSession = signal<DanmakuSessionState>({ status: "idle" });

export const danmakuSearchResults = signal<DanDanPlayMatchCandidate[]>([]);
export const danmakuSearchLoading = signal<boolean>(false);
export const danmakuSearchError = signal<{
  kind: DanmakuErrorKind;
  message: string;
  errorCode?: number | string;
} | null>(null);

const autoMatchCache = new Map<string, DanmakuBoundEpisode>();
const commentCache = new Map<string, CommentCacheEntry>();
const inFlightDownloads = new Map<string, Promise<DanmakuResult<DanmakuComment[]>>>();

// Fallback in-memory maps used only when StateStore cannot persist (e.g. unavailable or synthetic sourceId without a DB row).
const fallbackBindingsBySource = new Map<string, Record<string, DanmakuManualBinding>>();
const fallbackOffsetsBySource = new Map<string, Record<string, number>>();

let loadGeneration = 0;
let searchGeneration = 0;
let activeWork: ActiveWorkRef | null = null;
let cachedAppIdentity: string | null = null;

function formatEpisodeLabel(animeTitle: string, episodeTitle: string): string {
  return episodeTitle ? `${animeTitle} · ${episodeTitle}` : animeTitle;
}

function workCacheKey(sourceId: string, itemId: string): string {
  return `${sourceId}:${itemId}`;
}

function isCurrentWork(gen: number, sourceId: string, itemId: string): boolean {
  return (
    gen === loadGeneration &&
    activeWork !== null &&
    activeWork.sourceId === sourceId &&
    activeWork.itemId === itemId
  );
}

function resolveAppIdentity(opts: DanmakuLoadOptions): string {
  if (opts.appIdentity) return opts.appIdentity;
  if (opts.transport) return "custom";
  if (cachedAppIdentity !== null) return cachedAppIdentity;
  try {
    const status = getDanmakuCredentialStatus();
    cachedAppIdentity = `${status.source}:${status.appIdPreview ?? "none"}`;
    return cachedAppIdentity;
  } catch {
    return "default";
  }
}

function buildCommentCacheKey(
  episodeId: number,
  withRelated: boolean,
  chConvert: number,
  opts: DanmakuLoadOptions,
): string {
  return `${resolveAppIdentity(opts)}:${episodeId}:related=${withRelated}:ch=${chConvert}`;
}

export function resolveCommentCacheTtlMs(
  item: DanmakuWorkItem | undefined,
  nowMs: number,
): number {
  const raw = item?.PremiereDate;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && nowMs - parsed <= RECENT_PREMIERE_WINDOW_MS) {
      return RECENT_EPISODE_TTL_MS;
    }
  }
  return DEFAULT_COMMENT_TTL_MS;
}

function getCachedComments(key: string, nowMs: number): DanmakuComment[] | null {
  const entry = commentCache.get(key);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    commentCache.delete(key);
    return null;
  }
  // Refresh LRU order.
  commentCache.delete(key);
  commentCache.set(key, entry);
  return entry.comments;
}

function setCachedComments(key: string, comments: DanmakuComment[], expiresAt: number): void {
  if (commentCache.has(key)) {
    commentCache.delete(key);
  }
  commentCache.set(key, { comments, expiresAt });
  while (commentCache.size > MAX_COMMENT_CACHE_ENTRIES) {
    const oldestKey = commentCache.keys().next().value;
    if (oldestKey === undefined) break;
    commentCache.delete(oldestKey);
  }
}

function safeGetSetting(scope: "global" | "device", namespace: string): string {
  try {
    return typeof StateStore?.getSetting === "function"
      ? StateStore.getSetting(scope, namespace)
      : "";
  } catch {
    return "";
  }
}

function safeSetSetting(scope: "global" | "device", namespace: string, value: unknown): boolean {
  try {
    return typeof StateStore?.setSetting === "function"
      ? StateStore.setSetting(scope, namespace, JSON.stringify(value))
      : false;
  } catch {
    return false;
  }
}

function safeGetSourceSetting(sourceId: string, namespace: string): string {
  try {
    return typeof StateStore?.getSourceSetting === "function"
      ? StateStore.getSourceSetting(sourceId, namespace)
      : "";
  } catch {
    return "";
  }
}

function safeSetSourceSetting(
  sourceId: string,
  namespace: string,
  value: unknown,
): boolean {
  try {
    return typeof StateStore?.setSourceSetting === "function"
      ? StateStore.setSourceSetting(sourceId, namespace, "global", JSON.stringify(value))
      : false;
  } catch {
    return false;
  }
}

function safeDeleteSourceSetting(sourceId: string, namespace: string): boolean {
  try {
    return typeof StateStore?.deleteSourceSetting === "function"
      ? StateStore.deleteSourceSetting(sourceId, namespace)
      : false;
  } catch {
    return false;
  }
}

function sanitizeDanmakuPrefs(raw: Partial<DanmakuPreferences> | null | undefined): DanmakuPreferences {
  const src = raw ?? {};
  return {
    enabled: typeof src.enabled === "boolean" ? src.enabled : DEFAULT_DANMAKU_PREFS.enabled,
    opacity:
      typeof src.opacity === "number" && Number.isFinite(src.opacity)
        ? Math.min(1, Math.max(0.1, src.opacity))
        : DEFAULT_DANMAKU_PREFS.opacity,
    fontScale:
      typeof src.fontScale === "number" && Number.isFinite(src.fontScale)
        ? Math.min(2.5, Math.max(0.5, src.fontScale))
        : DEFAULT_DANMAKU_PREFS.fontScale,
    areaRatio:
      typeof src.areaRatio === "number" && Number.isFinite(src.areaRatio)
        ? Math.min(1, Math.max(0.1, src.areaRatio))
        : DEFAULT_DANMAKU_PREFS.areaRatio,
    speedPxPerSec:
      typeof src.speedPxPerSec === "number" && Number.isFinite(src.speedPxPerSec)
        ? Math.min(600, Math.max(60, src.speedPxPerSec))
        : DEFAULT_DANMAKU_PREFS.speedPxPerSec,
    maxOnScreen:
      typeof src.maxOnScreen === "number" && Number.isFinite(src.maxOnScreen)
        ? Math.min(300, Math.max(10, Math.round(src.maxOnScreen)))
        : DEFAULT_DANMAKU_PREFS.maxOnScreen,
    blockedKeywords: Array.isArray(src.blockedKeywords)
      ? src.blockedKeywords.filter((k): k is string => typeof k === "string")
      : [...DEFAULT_DANMAKU_PREFS.blockedKeywords],
    privacyAcknowledged:
      typeof src.privacyAcknowledged === "boolean"
        ? src.privacyAcknowledged
        : DEFAULT_DANMAKU_PREFS.privacyAcknowledged,
  };
}

function readManualBindingsMap(sourceId: string): Record<string, DanmakuManualBinding> {
  const raw = safeGetSourceSetting(sourceId, DANMAKU_BINDINGS_NS);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, DanmakuManualBinding> = {};
        for (const [itemId, entry] of Object.entries(parsed as Record<string, unknown>)) {
          if (!entry || typeof entry !== "object") continue;
          const row = entry as Partial<DanmakuManualBinding>;
          if (typeof row.episodeId !== "number" || !Number.isFinite(row.episodeId) || row.episodeId <= 0) {
            continue;
          }
          out[itemId] = {
            episodeId: row.episodeId,
            animeId: typeof row.animeId === "number" && Number.isFinite(row.animeId) ? row.animeId : 0,
            animeTitle: typeof row.animeTitle === "string" ? row.animeTitle : "",
            episodeTitle: typeof row.episodeTitle === "string" ? row.episodeTitle : "",
            updatedAt: typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
          };
        }
        return out;
      }
    } catch {
      // Fall through to fallback map.
    }
  }
  return { ...fallbackBindingsBySource.get(sourceId) };
}

function writeManualBindingsMap(
  sourceId: string,
  map: Record<string, DanmakuManualBinding>,
): void {
  const saved = safeSetSourceSetting(sourceId, DANMAKU_BINDINGS_NS, map);
  if (saved) {
    fallbackBindingsBySource.delete(sourceId);
  } else {
    fallbackBindingsBySource.set(sourceId, { ...map });
  }
}

function readOffsetsMap(sourceId: string): Record<string, number> {
  const raw = safeGetSourceSetting(sourceId, DANMAKU_OFFSETS_NS);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, number> = {};
        for (const [itemId, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "number" && Number.isFinite(value)) {
            out[itemId] = value;
          }
        }
        return out;
      }
    } catch {
      // Fall through to fallback map.
    }
  }
  return { ...fallbackOffsetsBySource.get(sourceId) };
}

function writeOffsetsMap(sourceId: string, map: Record<string, number>): void {
  const saved = safeSetSourceSetting(sourceId, DANMAKU_OFFSETS_NS, map);
  if (saved) {
    fallbackOffsetsBySource.delete(sourceId);
  } else {
    fallbackOffsetsBySource.set(sourceId, { ...map });
  }
}

function commitSessionState(
  state: DanmakuSessionState,
  comments: DanmakuComment[] = [],
): void {
  danmakuSession.set(state);
  switch (state.status) {
    case "loading":
      danmakuLoading.set(true);
      danmakuComments.set([]);
      danmakuMatchedTitle.set(state.boundLabel ?? null);
      break;
    case "matched":
      danmakuLoading.set(false);
      danmakuComments.set(comments);
      danmakuMatchedTitle.set(state.label);
      break;
    case "empty":
      danmakuLoading.set(false);
      danmakuComments.set([]);
      danmakuMatchedTitle.set(state.label);
      break;
    case "error":
      danmakuLoading.set(false);
      danmakuComments.set([]);
      danmakuMatchedTitle.set(state.boundEpisode?.label ?? null);
      break;
    case "idle":
    case "disabled":
    case "unmatched":
    case "needs_confirmation":
      danmakuLoading.set(false);
      danmakuComments.set([]);
      danmakuMatchedTitle.set(null);
      break;
  }
}

async function fetchCommentsWithCacheAndDedup(
  episodeId: number,
  item: DanmakuWorkItem | undefined,
  opts: DanmakuLoadOptions = {},
): Promise<DanmakuResult<DanmakuComment[]>> {
  const now = opts.now ?? Date.now;
  const withRelated = opts.withRelated ?? true;
  const chConvert = opts.chConvert ?? 0;
  const cacheKey = buildCommentCacheKey(episodeId, withRelated, chConvert, opts);

  if (!opts.forceRefresh) {
    const cached = getCachedComments(cacheKey, now());
    if (cached !== null) {
      return { ok: true, data: cached };
    }
    const existing = inFlightDownloads.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const request = fetchDanDanPlayCommentsDetailed(
    episodeId,
    { withRelated, chConvert },
    opts.transport,
  )
    .then((result) => {
      if (result.ok && inFlightDownloads.get(cacheKey) === request) {
        const nowMs = now();
        const ttlMs = resolveCommentCacheTtlMs(item, nowMs);
        setCachedComments(cacheKey, result.data, nowMs + ttlMs);
      }
      return result;
    })
    .finally(() => {
      if (inFlightDownloads.get(cacheKey) === request) {
        inFlightDownloads.delete(cacheKey);
      }
    });

  inFlightDownloads.set(cacheKey, request);
  return request;
}

async function downloadForBoundEpisode(
  gen: number,
  sourceId: string,
  itemId: string,
  bound: DanmakuBoundEpisode,
  item: DanmakuWorkItem | undefined,
  opts: DanmakuLoadOptions = {},
): Promise<number> {
  commitSessionState({ status: "loading", boundLabel: bound.label });
  const result = await fetchCommentsWithCacheAndDedup(bound.episodeId, item, opts);
  if (!isCurrentWork(gen, sourceId, itemId)) return 0;

  if (!result.ok) {
    const logFn = result.kind === "auth_failed" ? logger.error : logger.warn;
    logFn("danmaku", "Danmaku comment download failed", {
      code: "danmaku.download_failed",
      error: result.message,
      context: {
        kind: result.kind,
        errorCode: result.errorCode,
        episodeId: bound.episodeId,
        isManual: bound.isManual,
      },
    });
    commitSessionState({
      status: "error",
      kind: result.kind,
      message: result.message,
      errorCode: result.errorCode,
      boundEpisode: bound,
    });
    return 0;
  }

  if (result.data.length === 0) {
    logger.info("danmaku", "Danmaku episode has no comments", {
      code: "danmaku.empty",
      count: 0,
      context: {
        episodeId: bound.episodeId,
        isManual: bound.isManual,
      },
    });
    commitSessionState({
      status: "empty",
      episodeId: bound.episodeId,
      label: bound.label,
      isManual: bound.isManual,
    });
    return 0;
  }

  logger.info("danmaku", "Danmaku comments loaded", {
    code: "danmaku.loaded",
    count: result.data.length,
    context: {
      episodeId: bound.episodeId,
      isManual: bound.isManual,
    },
  });
  commitSessionState(
    {
      status: "matched",
      episodeId: bound.episodeId,
      label: bound.label,
      count: result.data.length,
      isManual: bound.isManual,
    },
    result.data,
  );
  return result.data.length;
}

export function hydrateDanmakuPreferences(): DanmakuPreferences {
  const raw = safeGetSetting("global", DANMAKU_PREFS_NS);
  let parsed: Partial<DanmakuPreferences> | null = null;
  if (raw) {
    try {
      const data: unknown = JSON.parse(raw);
      if (data && typeof data === "object" && !Array.isArray(data)) {
        parsed = data as Partial<DanmakuPreferences>;
      }
    } catch {
      parsed = null;
    }
  }
  const prefs = sanitizeDanmakuPrefs(parsed);
  danmakuPrefs.set(prefs);
  return prefs;
}

export function updateDanmakuPrefs(patch: Partial<DanmakuPreferences>): void {
  const prev = danmakuPrefs();
  const next = sanitizeDanmakuPrefs({ ...prev, ...patch });
  danmakuPrefs.set(next);
  safeSetSetting("global", DANMAKU_PREFS_NS, next);

  if (prev.enabled && !next.enabled) {
    loadGeneration++;
    commitSessionState({ status: "disabled" });
  }
}

export function getDanmakuManualBinding(
  sourceId: string,
  itemId: string,
): DanmakuManualBinding | null {
  const map = readManualBindingsMap(sourceId);
  return map[itemId] ?? null;
}

export function getDanmakuItemOffset(sourceId: string, itemId: string): number {
  const map = readOffsetsMap(sourceId);
  const value = map[itemId];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function setDanmakuItemOffset(
  sourceId: string,
  itemId: string,
  offsetSec: number,
): void {
  const sanitized = Number.isFinite(offsetSec) ? offsetSec : 0;
  const map = readOffsetsMap(sourceId);
  if (sanitized === 0) {
    delete map[itemId];
  } else {
    map[itemId] = sanitized;
  }
  writeOffsetsMap(sourceId, map);
  if (!activeWork || (activeWork.sourceId === sourceId && activeWork.itemId === itemId)) {
    danmakuOffsetSec.set(sanitized);
  }
}

export function clearDanmakuSourceData(sourceId: string): void {
  safeDeleteSourceSetting(sourceId, DANMAKU_BINDINGS_NS);
  safeDeleteSourceSetting(sourceId, DANMAKU_OFFSETS_NS);
  fallbackBindingsBySource.delete(sourceId);
  fallbackOffsetsBySource.delete(sourceId);
  const prefix = `${sourceId}:`;
  for (const key of autoMatchCache.keys()) {
    if (key.startsWith(prefix)) {
      autoMatchCache.delete(key);
    }
  }
  if (activeWork && activeWork.sourceId === sourceId) {
    clearDanmakuSession();
  }
  logger.info("danmaku", "Cleared danmaku bindings and offsets for source", {
    code: "danmaku.source_cleared",
  });
}

export function clearDanmakuSession(): void {
  loadGeneration++;
  searchGeneration++;
  activeWork = null;
  danmakuOffsetSec.set(0);
  danmakuSearchResults.set([]);
  danmakuSearchLoading.set(false);
  danmakuSearchError.set(null);
  commitSessionState({ status: "idle" });
}

export async function loadDanmakuForWork(
  sourceId: string,
  item: DanmakuWorkItem,
  durationSeconds: number,
  opts: DanmakuLoadOptions = {},
): Promise<number> {
  const gen = ++loadGeneration;
  activeWork = { sourceId, itemId: item.Id };
  danmakuOffsetSec.set(getDanmakuItemOffset(sourceId, item.Id));

  if (!danmakuPrefs().enabled) {
    commitSessionState({ status: "disabled" });
    return 0;
  }

  const manual = getDanmakuManualBinding(sourceId, item.Id);
  let bound: DanmakuBoundEpisode | null = manual
    ? {
        episodeId: manual.episodeId,
        label: formatEpisodeLabel(manual.animeTitle, manual.episodeTitle),
        isManual: true,
      }
    : (autoMatchCache.get(workCacheKey(sourceId, item.Id)) ?? null);

  if (!bound) {
    commitSessionState({ status: "loading" });
    const matchRes = await matchDanDanPlayEpisodeDetailed(item, durationSeconds, opts.transport);
    if (!isCurrentWork(gen, sourceId, item.Id)) return 0;

    if (!matchRes.ok) {
      const logFn = matchRes.kind === "auth_failed" ? logger.error : logger.warn;
      logFn("danmaku", "Danmaku episode match failed", {
        code: "danmaku.match_failed",
        error: matchRes.message,
        context: {
          kind: matchRes.kind,
          errorCode: matchRes.errorCode,
        },
      });
      commitSessionState({
        status: "error",
        kind: matchRes.kind,
        message: matchRes.message,
        errorCode: matchRes.errorCode,
      });
      return 0;
    }

    const { isMatched, candidates } = matchRes.data;
    if (candidates.length === 0) {
      logger.info("danmaku", "Danmaku episode match returned no candidates", {
        code: "danmaku.unmatched",
      });
      commitSessionState({ status: "unmatched" });
      return 0;
    }

    if (!isMatched || candidates.length !== 1) {
      logger.info("danmaku", "Danmaku episode match requires user confirmation", {
        code: "danmaku.needs_confirmation",
        count: candidates.length,
      });
      commitSessionState({ status: "needs_confirmation", candidates });
      return 0;
    }

    const candidate = candidates[0]!;
    bound = {
      episodeId: candidate.episodeId,
      label: formatEpisodeLabel(candidate.animeTitle, candidate.episodeTitle),
      isManual: false,
    };
    autoMatchCache.set(workCacheKey(sourceId, item.Id), bound);
  }

  return downloadForBoundEpisode(gen, sourceId, item.Id, bound, item, opts);
}

export async function bindAndLoadDanmakuEpisode(
  sourceId: string,
  itemId: string,
  candidate: DanDanPlayMatchCandidate,
  opts: DanmakuLoadOptions = {},
): Promise<number> {
  const gen = ++loadGeneration;
  const now = opts.now ?? Date.now;
  activeWork = { sourceId, itemId };
  danmakuOffsetSec.set(getDanmakuItemOffset(sourceId, itemId));

  const map = readManualBindingsMap(sourceId);
  map[itemId] = {
    episodeId: candidate.episodeId,
    animeId: candidate.animeId,
    animeTitle: candidate.animeTitle,
    episodeTitle: candidate.episodeTitle,
    updatedAt: now(),
  };
  writeManualBindingsMap(sourceId, map);
  autoMatchCache.delete(workCacheKey(sourceId, itemId));

  const bound: DanmakuBoundEpisode = {
    episodeId: candidate.episodeId,
    label: formatEpisodeLabel(candidate.animeTitle, candidate.episodeTitle),
    isManual: true,
  };
  logger.info("danmaku", "Manually bound danmaku episode", {
    code: "danmaku.rebound",
    context: { episodeId: candidate.episodeId },
  });

  return downloadForBoundEpisode(gen, sourceId, itemId, bound, opts.item, opts);
}

export async function resetDanmakuBinding(
  sourceId: string,
  itemId: string,
  item: DanmakuWorkItem,
  durationSeconds: number,
  opts: DanmakuLoadOptions = {},
): Promise<number> {
  const map = readManualBindingsMap(sourceId);
  if (itemId in map) {
    delete map[itemId];
    writeManualBindingsMap(sourceId, map);
  }
  autoMatchCache.delete(workCacheKey(sourceId, itemId));
  return loadDanmakuForWork(sourceId, item, durationSeconds, opts);
}

export async function retryDanmakuLoad(
  sourceId: string,
  item: DanmakuWorkItem,
  durationSeconds: number,
  opts: DanmakuLoadOptions = {},
): Promise<number> {
  if (!danmakuPrefs().enabled) {
    loadGeneration++;
    activeWork = { sourceId, itemId: item.Id };
    danmakuOffsetSec.set(getDanmakuItemOffset(sourceId, item.Id));
    commitSessionState({ status: "disabled" });
    return 0;
  }

  const current = danmakuSession();
  if (
    current.status === "error" &&
    current.boundEpisode &&
    activeWork &&
    activeWork.sourceId === sourceId &&
    activeWork.itemId === item.Id
  ) {
    const gen = ++loadGeneration;
    danmakuOffsetSec.set(getDanmakuItemOffset(sourceId, item.Id));
    return downloadForBoundEpisode(gen, sourceId, item.Id, current.boundEpisode, item, opts);
  }

  return loadDanmakuForWork(sourceId, item, durationSeconds, opts);
}

export async function searchDanDanPlayForUi(
  query: string,
  episodeNumber?: number,
  opts: { transport?: DanmakuTransport } = {},
): Promise<DanmakuResult<DanDanPlayMatchCandidate[]> | null> {
  const gen = ++searchGeneration;
  const trimmed = query.trim();
  if (!trimmed) {
    danmakuSearchResults.set([]);
    danmakuSearchLoading.set(false);
    danmakuSearchError.set(null);
    return { ok: true, data: [] };
  }

  danmakuSearchLoading.set(true);
  danmakuSearchError.set(null);

  const result = await searchDanDanPlayEpisodesDetailed(trimmed, episodeNumber, opts.transport);
  if (gen !== searchGeneration) return null;

  danmakuSearchLoading.set(false);
  if (result.ok) {
    danmakuSearchResults.set(result.data);
  } else {
    const logFn = result.kind === "auth_failed" ? logger.error : logger.warn;
    logFn("danmaku", "Danmaku episode search failed", {
      code: "danmaku.search_failed",
      error: result.message,
      context: {
        kind: result.kind,
        errorCode: result.errorCode,
      },
    });
    danmakuSearchResults.set([]);
    danmakuSearchError.set({
      kind: result.kind,
      message: result.message,
      errorCode: result.errorCode,
    });
  }
  return result;
}

export function clearDanmakuContentCache(): void {
  cachedAppIdentity = null;
  commentCache.clear();
  autoMatchCache.clear();
  inFlightDownloads.clear();
}
