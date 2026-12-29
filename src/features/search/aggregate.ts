import type { MediaServerKind } from "../../lib/mediabrowser/types";
import {
  sourceItemKey,
  type MediaCard,
  type MergedWorkSource,
  type SourceItemRef,
} from "../../sources/catalog";

export interface ServerSearchTarget {
  sourceId: string;
  sourceName: string;
  serverKind: MediaServerKind;
  userId: string;
}

export interface ServerSearchBatch {
  target: ServerSearchTarget;
  items: MediaCard[];
}

const PROVIDER_ID_FAMILIES: ReadonlyArray<readonly string[]> = [
  ["tmdb", "tmdbid"],
  ["imdb", "imdbid"],
  ["tvdb", "tvdbid"],
  ["bangumi", "bgm", "bgmid", "bangumiid"],
  ["anilist", "anilistid"],
];

function lookupProviderId(
  providerIds: Record<string, string> | undefined,
  keys: readonly string[],
): string | null {
  if (!providerIds) return null;
  const lowered = new Map<string, string>();
  for (const [k, v] of Object.entries(providerIds)) {
    if (typeof v === "string" && v.trim()) {
      lowered.set(k.toLowerCase(), v.trim());
    }
  }
  for (const key of keys) {
    const val = lowered.get(key.toLowerCase());
    if (val) return val;
  }
  return null;
}

/**
 * Returns true if two provider ID maps disagree on any same-kind external ID
 * (TMDB, IMDb, TVDB, Bangumi, AniList). Conflicting candidates must never merge.
 */
export function hasConflictingProviderIds(
  a?: Record<string, string>,
  b?: Record<string, string>,
): boolean {
  if (!a || !b) return false;
  for (const keys of PROVIDER_ID_FAMILIES) {
    const valA = lookupProviderId(a, keys)?.toLowerCase();
    const valB = lookupProviderId(b, keys)?.toLowerCase();
    if (valA && valB && valA !== valB) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true for fallback title keys or episode keys with missing season/episode numbers.
 */
export function isWeakMergeKey(key: string): boolean {
  if (key.startsWith("title:")) return true;
  return /:s(?:u|\d+)eu(?::|$)|:sue(?:\d+|u)(?::|$)/.test(key);
}

function normalizeTitle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-_:：·・,，.。!！?？'"“”‘’()（）[\]【】]+/g, "");
}

/**
 * Computes a deterministic cross-server merge key for a work.
 * Priority: TMDB > IMDb > TVDB > normalized title + year (+ season/episode for episodes).
 * Missing season/episode numbers are encoded with explicit `u` markers plus an item-unique suffix
 * so they never collide with specials (S00E00) or other unnumbered episodes.
 */
export function computeWorkMergeKey(card: MediaCard): string {
  let episodeSuffix = "";
  if (card.kind === "episode") {
    const hasSeason = typeof card.season === "number" && Number.isFinite(card.season);
    const hasEpisode = typeof card.episode === "number" && Number.isFinite(card.episode);
    if (hasSeason && hasEpisode) {
      episodeSuffix = `:s${card.season}e${card.episode}`;
    } else {
      const sPart = hasSeason ? String(card.season) : "u";
      const ePart = hasEpisode ? String(card.episode) : "u";
      const itemUnique = `${card.sourceId ?? ""}:${card.userId ?? ""}:${card.id}`;
      episodeSuffix = `:s${sPart}e${ePart}:item:${itemUnique}`;
    }
  }

  const tmdb = lookupProviderId(card.providerIds, ["tmdb", "tmdbid"]);
  if (tmdb) return `tmdb:${card.kind}:${tmdb.toLowerCase()}${episodeSuffix}`;

  const imdb = lookupProviderId(card.providerIds, ["imdb", "imdbid"]);
  if (imdb) return `imdb:${card.kind}:${imdb.toLowerCase()}${episodeSuffix}`;

  const tvdb = lookupProviderId(card.providerIds, ["tvdb", "tvdbid"]);
  if (tvdb) return `tvdb:${card.kind}:${tvdb.toLowerCase()}${episodeSuffix}`;

  const baseTitle =
    card.kind === "episode" && card.series
      ? `${normalizeTitle(card.series)}:${normalizeTitle(card.title)}`
      : normalizeTitle(card.title);
  const yearPart = typeof card.year === "number" && card.year > 0 ? String(card.year) : "";
  return `title:${card.kind}:${baseTitle}:${yearPart}${episodeSuffix}`;
}

function cardRichnessScore(card: MediaCard, activeServerId?: string | null): number {
  let score = 0;
  if (activeServerId && card.sourceId === activeServerId) score += 100;
  if (card.image("portrait")) score += 20;
  if (card.overview?.trim()) score += 10;
  if (typeof card.rating === "number" && card.rating > 0) score += 5;
  return score;
}

/**
 * Merges search results from multiple servers into deduplicated MediaCards,
 * attaching all matching server origins in `mergedSources`.
 */
export function mergeAggregatedCards(
  batches: ServerSearchBatch[],
  activeServerId?: string | null,
): MediaCard[] {
  interface Group {
    primary: MediaCard;
    primaryScore: number;
    cards: MediaCard[];
    sources: MergedWorkSource[];
    seenSourceItem: Set<string>;
  }

  const groupsByKey = new Map<string, Group[]>();
  const allGroups: Group[] = [];

  for (const batch of batches) {
    const { sourceId, sourceName, serverKind, userId } = batch.target;
    for (const rawCard of batch.items) {
      const sourceRef: SourceItemRef = {
        sourceId,
        sourceName,
        serverKind,
        userId,
        itemId: rawCard.id,
      };
      const tagged: MediaCard = {
        ...rawCard,
        sourceId,
        sourceName,
        serverKind,
        userId,
        sourceRef,
      };
      const key = computeWorkMergeKey(tagged);
      const sourceEntry: MergedWorkSource = {
        sourceId,
        sourceName,
        serverKind,
        userId,
        itemId: rawCard.id,
      };
      const dedupToken = sourceItemKey(sourceEntry);
      const score = cardRichnessScore(tagged, activeServerId);

      const candidates = groupsByKey.get(key) ?? [];
      const compatible = candidates.find(
        (g) =>
          (tagged.kind !== "episode" ||
            Boolean(g.primary.isSpecial) === Boolean(tagged.isSpecial)) &&
          !g.cards.some((existingCard) =>
            hasConflictingProviderIds(existingCard.providerIds, tagged.providerIds),
          ),
      );

      if (!compatible) {
        const created: Group = {
          primary: tagged,
          primaryScore: score,
          cards: [tagged],
          sources: [sourceEntry],
          seenSourceItem: new Set([dedupToken]),
        };
        candidates.push(created);
        groupsByKey.set(key, candidates);
        allGroups.push(created);
      } else {
        compatible.cards.push(tagged);
        if (!compatible.seenSourceItem.has(dedupToken)) {
          compatible.seenSourceItem.add(dedupToken);
          compatible.sources.push(sourceEntry);
        }
        if (score > compatible.primaryScore) {
          compatible.primary = tagged;
          compatible.primaryScore = score;
        }
      }
    }
  }

  return allGroups.map((g) => {
    const sortedSources = [...g.sources].sort((a, b) => {
      if (activeServerId) {
        if (a.sourceId === activeServerId && b.sourceId !== activeServerId) return -1;
        if (b.sourceId === activeServerId && a.sourceId !== activeServerId) return 1;
      }
      return 0;
    });
    return {
      ...g.primary,
      mergedSources: sortedSources,
    };
  });
}

export interface AggregatedSearchOptions {
  timeoutMs?: number;
  activeServerId?: string | null;
  onIncremental?: (merged: MediaCard[], completedServers: number, totalServers: number) => void;
}

/**
 * Runs concurrent searches across all targets with per-server timeout isolation
 * and incremental merge callbacks so slow servers never block fast results.
 */
export async function runAggregatedSearch(
  targets: ServerSearchTarget[],
  query: string,
  searchOne: (target: ServerSearchTarget, query: string) => Promise<MediaCard[]>,
  options: AggregatedSearchOptions = {},
): Promise<{ items: MediaCard[]; succeededCount: number; failedCount: number }> {
  const timeoutMs = options.timeoutMs ?? 4000;
  const batches: ServerSearchBatch[] = [];
  let succeededCount = 0;
  let failedCount = 0;
  let completed = 0;

  await Promise.all(
    targets.map(async (target) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const items = await Promise.race<MediaCard[]>([
          searchOne(target, query),
          new Promise<MediaCard[]>((_, reject) => {
            timer = setTimeout(() => reject(new Error("search timeout")), timeoutMs);
          }),
        ]);
        batches.push({ target, items });
        succeededCount++;
      } catch {
        failedCount++;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        completed++;
        if (options.onIncremental) {
          const merged = mergeAggregatedCards(batches, options.activeServerId);
          options.onIncremental(merged, completed, targets.length);
        }
      }
    }),
  );

  return {
    items: mergeAggregatedCards(batches, options.activeServerId),
    succeededCount,
    failedCount,
  };
}
