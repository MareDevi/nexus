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

function lookupProviderId(
  providerIds: Record<string, string> | undefined,
  keys: string[],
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

function normalizeTitle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s\-_:：·・,，.。!！?？'"“”‘’()（）[\]【】]+/g, "");
}

/**
 * Computes a deterministic cross-server merge key for a work.
 * Priority: TMDB > IMDb > TVDB > normalized title + year (+ season/episode for episodes).
 */
export function computeWorkMergeKey(card: MediaCard): string {
  const episodeSuffix =
    card.kind === "episode"
      ? `:s${card.season ?? 0}e${card.episode ?? 0}`
      : "";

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
    sources: MergedWorkSource[];
    seenSourceItem: Set<string>;
  }

  const groups = new Map<string, Group>();
  const order: string[] = [];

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

      const existing = groups.get(key);
      if (!existing) {
        order.push(key);
        groups.set(key, {
          primary: tagged,
          primaryScore: score,
          sources: [sourceEntry],
          seenSourceItem: new Set([dedupToken]),
        });
      } else {
        if (!existing.seenSourceItem.has(dedupToken)) {
          existing.seenSourceItem.add(dedupToken);
          existing.sources.push(sourceEntry);
        }
        if (score > existing.primaryScore) {
          existing.primary = tagged;
          existing.primaryScore = score;
        }
      }
    }
  }

  return order.map((key) => {
    const g = groups.get(key)!;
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
