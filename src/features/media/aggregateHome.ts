import {
  sourceItemKey,
  type MediaCard,
  type MergedWorkSource,
  type SourceItemRef,
} from "../../sources/catalog";
import {
  computeWorkMergeKey,
  hasConflictingProviderIds,
  type ServerSearchBatch,
  type ServerSearchTarget,
} from "../search/aggregate";
import type { ServerFetchStatus } from "./browseScope";
import { classifyWork, type SmartCategory } from "./classification";

export const DEFAULT_PER_SERVER_TIMEOUT_MS = 4000;

export const SMART_SHELF_ORDER: readonly SmartCategory[] = [
  "anime",
  "movies",
  "series",
  "animation",
  "variety",
  "movie-cn",
  "movie-jp-kr",
  "movie-western",
] as const;

export interface SmartCategoryShelf {
  category: SmartCategory;
  items: MediaCard[];
}

export interface BuildSmartCategoryShelvesOptions {
  maxItemsPerShelf?: number;
  manualOverrides?: Record<string, SmartCategory[]>;
}

export function buildSmartCategoryShelves(
  cards: readonly MediaCard[],
  options?: BuildSmartCategoryShelvesOptions,
): SmartCategoryShelf[] {
  const maxItemsPerShelf = options?.maxItemsPerShelf ?? 16;
  const manualOverrides = options?.manualOverrides;

  const buckets = new Map<SmartCategory, MediaCard[]>();
  const seenPerCategory = new Map<SmartCategory, Set<string>>();
  for (const category of SMART_SHELF_ORDER) {
    buckets.set(category, []);
    seenPerCategory.set(category, new Set());
  }

  for (const card of cards) {
    const itemKey = card.sourceRef ? sourceItemKey(card.sourceRef) : card.id;
    const manualCategories = manualOverrides
      ? manualOverrides[itemKey] ??
        manualOverrides[card.id] ??
        manualOverrides[computeWorkMergeKey(card)]
      : undefined;
    const { categories } = classifyWork({
      kind: card.kind,
      genres: card.genres,
      tags: card.tags,
      productionLocations: card.productionLocations,
      manualCategories,
    });

    for (const category of categories) {
      const bucket = buckets.get(category);
      const seen = seenPerCategory.get(category);
      if (!bucket || !seen) continue;
      if (bucket.length >= maxItemsPerShelf || seen.has(itemKey)) continue;
      seen.add(itemKey);
      bucket.push(card);
    }
  }

  const shelves: SmartCategoryShelf[] = [];
  for (const category of SMART_SHELF_ORDER) {
    const items = buckets.get(category)!;
    if (items.length > 0) {
      shelves.push({ category, items });
    }
  }
  return shelves;
}

export function parseIsoTimestamp(raw?: string): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function tagCard(card: MediaCard, target: ServerSearchTarget): MediaCard {
  const sourceRef: SourceItemRef = {
    sourceId: target.sourceId,
    sourceName: target.sourceName,
    serverKind: target.serverKind,
    userId: target.userId,
    itemId: card.id,
  };
  return {
    ...card,
    sourceId: target.sourceId,
    sourceName: target.sourceName,
    serverKind: target.serverKind,
    userId: target.userId,
    sourceRef,
  };
}

function baseRichnessScore(
  card: MediaCard,
  preferredSourceId?: string | null,
  activeServerId?: string | null,
): number {
  let score = 0;
  if (preferredSourceId && card.sourceId === preferredSourceId) score += 200;
  if (activeServerId && card.sourceId === activeServerId) score += 100;
  if (card.image("portrait")) score += 20;
  if (card.overview?.trim()) score += 10;
  if (typeof card.rating === "number" && card.rating > 0) score += 5;
  return score;
}

interface MergeGroup {
  key: string;
  primary: MediaCard;
  primaryScore: number;
  cards: MediaCard[];
  sources: MergedWorkSource[];
  seenSourceItem: Set<string>;
  firstBatchIndex: number;
  firstItemIndex: number;
}

function isCompatibleWithGroup(group: MergeGroup, candidate: MediaCard): boolean {
  if (
    candidate.kind === "episode" &&
    Boolean(group.primary.isSpecial) !== Boolean(candidate.isSpecial)
  ) {
    return false;
  }
  return !group.cards.some((existing) =>
    hasConflictingProviderIds(existing.providerIds, candidate.providerIds),
  );
}

function groupBatchesConflictSafe(
  batches: ServerSearchBatch[],
  options?: {
    preferredSourceByKey?: Record<string, string>;
    activeServerId?: string | null;
  },
): MergeGroup[] {
  const groupsByKey = new Map<string, MergeGroup[]>();
  const allGroups: MergeGroup[] = [];

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex]!;
    const { target, items } = batch;
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const tagged = tagCard(items[itemIndex]!, target);
      const key = computeWorkMergeKey(tagged);
      const preferredSourceId = options?.preferredSourceByKey?.[key] ?? null;
      const score = baseRichnessScore(tagged, preferredSourceId, options?.activeServerId);
      const sourceEntry: MergedWorkSource = {
        sourceId: target.sourceId,
        sourceName: target.sourceName,
        serverKind: target.serverKind,
        userId: target.userId,
        itemId: tagged.id,
      };
      const dedupToken = sourceItemKey(sourceEntry);

      const candidates = groupsByKey.get(key) ?? [];
      const compatible = candidates.find((g) => isCompatibleWithGroup(g, tagged));

      if (!compatible) {
        const created: MergeGroup = {
          key,
          primary: tagged,
          primaryScore: score,
          cards: [tagged],
          sources: [sourceEntry],
          seenSourceItem: new Set([dedupToken]),
          firstBatchIndex: batchIndex,
          firstItemIndex: itemIndex,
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

  return allGroups;
}

function compareMergeSourcesStable(a: MergedWorkSource, b: MergedWorkSource): number {
  if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
  if (a.userId !== b.userId) return a.userId < b.userId ? -1 : 1;
  if (a.itemId !== b.itemId) return a.itemId < b.itemId ? -1 : 1;
  return 0;
}

function finalizeGroupCard(
  group: MergeGroup,
  preferredSourceId?: string | null,
  activeServerId?: string | null,
): MediaCard {
  const sortedSources = [...group.sources].sort((a, b) => {
    if (preferredSourceId) {
      if (a.sourceId === preferredSourceId && b.sourceId !== preferredSourceId) return -1;
      if (b.sourceId === preferredSourceId && a.sourceId !== preferredSourceId) return 1;
    }
    if (activeServerId) {
      if (a.sourceId === activeServerId && b.sourceId !== activeServerId) return -1;
      if (b.sourceId === activeServerId && a.sourceId !== activeServerId) return 1;
    }
    return compareMergeSourcesStable(a, b);
  });
  const primarySource = sortedSources[0];
  const primaryCard =
    primarySource &&
    group.cards.find(
      (card) =>
        card.sourceRef &&
        card.sourceRef.sourceId === primarySource.sourceId &&
        card.sourceRef.userId === primarySource.userId &&
        card.sourceRef.itemId === primarySource.itemId,
    );
  return {
    ...(primaryCard ?? group.primary),
    mergedSources: sortedSources,
  };
}

function interleaveUndated(groups: MergeGroup[]): MergeGroup[] {
  const rankByBatch = new Map<number, number>();
  const ranked = groups.map((group) => {
    const rank = rankByBatch.get(group.firstBatchIndex) ?? 0;
    rankByBatch.set(group.firstBatchIndex, rank + 1);
    return { group, rank };
  });
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.group.firstBatchIndex !== b.group.firstBatchIndex) {
      return a.group.firstBatchIndex - b.group.firstBatchIndex;
    }
    return a.group.firstItemIndex - b.group.firstItemIndex;
  });
  return ranked.map((entry) => entry.group);
}

export interface MergeResumeOptions {
  preferredSourceByKey?: Record<string, string>;
  activeServerId?: string | null;
}

/**
 * Merges Continue Watching (Resume) batches across servers:
 * - Sorts by reliable `lastPlayedDate` descending (never uses `progress` as a timestamp proxy).
 * - Places items without reliable `lastPlayedDate` after dated items, stably interleaved across servers.
 * - Deduplicates conflict-safely across servers, preferring previously chosen or active source.
 */
export function mergeResumeCards(
  batches: ServerSearchBatch[],
  options?: MergeResumeOptions,
): MediaCard[] {
  const groups = groupBatchesConflictSafe(batches, options);
  const dated: Array<{ group: MergeGroup; lastPlayedMs: number }> = [];
  const undated: MergeGroup[] = [];

  for (const group of groups) {
    let maxMs: number | null = null;
    for (const card of group.cards) {
      const ms = parseIsoTimestamp(card.lastPlayedDate);
      if (ms !== null && (maxMs === null || ms > maxMs)) {
        maxMs = ms;
      }
    }
    if (maxMs !== null) {
      dated.push({ group, lastPlayedMs: maxMs });
    } else {
      undated.push(group);
    }
  }

  dated.sort((a, b) => {
    if (b.lastPlayedMs !== a.lastPlayedMs) return b.lastPlayedMs - a.lastPlayedMs;
    if (a.group.firstBatchIndex !== b.group.firstBatchIndex) {
      return a.group.firstBatchIndex - b.group.firstBatchIndex;
    }
    return a.group.firstItemIndex - b.group.firstItemIndex;
  });

  const ordered = [...dated.map((entry) => entry.group), ...interleaveUndated(undated)];
  return ordered.map((group) =>
    finalizeGroupCard(
      group,
      options?.preferredSourceByKey?.[group.key] ?? null,
      options?.activeServerId,
    ),
  );
}

/**
 * Merges Up Next (NextUp) episode batches across servers:
 * - Filters out any episode already present in `resumeCards` (by sourceItemKey or conflict-free merge key).
 * - Preserves special episodes (`isSpecial`) distinctly and never merges conflicting season/episode/provider IDs.
 */
export function mergeNextUpCards(
  batches: ServerSearchBatch[],
  resumeCards: MediaCard[],
  activeServerId?: string | null,
): MediaCard[] {
  const resumeSourceKeys = new Set<string>();
  const resumeByMergeKey = new Map<string, MediaCard[]>();

  for (const card of resumeCards) {
    if (card.sourceRef) {
      resumeSourceKeys.add(sourceItemKey(card.sourceRef));
    } else if (card.sourceId && card.userId) {
      resumeSourceKeys.add(
        sourceItemKey({ sourceId: card.sourceId, userId: card.userId, itemId: card.id }),
      );
    }
    if (card.mergedSources) {
      for (const src of card.mergedSources) {
        resumeSourceKeys.add(sourceItemKey(src));
      }
    }
    const key = computeWorkMergeKey(card);
    const list = resumeByMergeKey.get(key) ?? [];
    list.push(card);
    resumeByMergeKey.set(key, list);
  }

  const isInResume = (card: MediaCard): boolean => {
    if (card.sourceRef && resumeSourceKeys.has(sourceItemKey(card.sourceRef))) {
      return true;
    }
    const key = computeWorkMergeKey(card);
    const matchingResume = resumeByMergeKey.get(key);
    if (!matchingResume) return false;
    return matchingResume.some(
      (r) =>
        Boolean(r.isSpecial) === Boolean(card.isSpecial) &&
        !hasConflictingProviderIds(r.providerIds, card.providerIds),
    );
  };

  const filteredBatches: ServerSearchBatch[] = batches.map((batch) => ({
    target: batch.target,
    items: batch.items.filter((raw) => !isInResume(tagCard(raw, batch.target))),
  }));

  const groups = groupBatchesConflictSafe(filteredBatches, { activeServerId });
  const ordered = interleaveUndated(groups);
  return ordered.map((group) => finalizeGroupCard(group, null, activeServerId));
}

/**
 * Merges Recently Added (Latest) batches across servers:
 * - Conflict-safe deduplication preserving `mergedSources`.
 * - Sorts by newest `dateCreated` across candidate sources descending, placing unknown dates after known dates.
 */
export function mergeLatestCards(
  batches: ServerSearchBatch[],
  activeServerId?: string | null,
): MediaCard[] {
  const groups = groupBatchesConflictSafe(batches, { activeServerId });
  const dated: Array<{ group: MergeGroup; newestCreatedMs: number }> = [];
  const undated: MergeGroup[] = [];

  for (const group of groups) {
    let maxMs: number | null = null;
    for (const card of group.cards) {
      const ms = parseIsoTimestamp(card.dateCreated);
      if (ms !== null && (maxMs === null || ms > maxMs)) {
        maxMs = ms;
      }
    }
    if (maxMs !== null) {
      dated.push({ group, newestCreatedMs: maxMs });
    } else {
      undated.push(group);
    }
  }

  dated.sort((a, b) => {
    if (b.newestCreatedMs !== a.newestCreatedMs) {
      return b.newestCreatedMs - a.newestCreatedMs;
    }
    if (a.group.firstBatchIndex !== b.group.firstBatchIndex) {
      return a.group.firstBatchIndex - b.group.firstBatchIndex;
    }
    return a.group.firstItemIndex - b.group.firstItemIndex;
  });

  const ordered = [...dated.map((entry) => entry.group), ...interleaveUndated(undated)];
  return ordered.map((group) => finalizeGroupCard(group, null, activeServerId));
}

class ServerTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Server request timed out after ${timeoutMs}ms`);
    this.name = "ServerTimeoutError";
  }
}

export interface PerServerBudgetedContext {
  attemptId: number;
  deadlineMs: number;
  remainingMs: () => number;
}

export interface PerServerBudgetedResult<T> {
  statuses: Record<string, ServerFetchStatus>;
  results: Record<string, T>;
  succeededIds: string[];
  failedIds: string[];
  timedOutIds: string[];
}

export interface RunPerServerBudgetedOptions<T> {
  timeoutMs?: number;
  attemptId?: number;
  isCurrent?: () => boolean;
  previousResults?: Record<string, T>;
  previousStatuses?: Record<string, ServerFetchStatus>;
  onlySourceIds?: ReadonlySet<string> | string[];
  onServerSettled?: (
    target: ServerSearchTarget,
    status: ServerFetchStatus,
    snapshot: PerServerBudgetedResult<T>,
  ) => void;
}

/**
 * Runs per-server async work concurrently with an isolated per-server timeout budget (default 4000ms).
 * Supports retrying only a subset of failed/timed-out servers while keeping already-succeeded results intact,
 * and discards stale completions when `isCurrent()` returns false.
 */
export async function runPerServerBudgeted<T>(
  targets: ServerSearchTarget[],
  fn: (target: ServerSearchTarget, ctx: PerServerBudgetedContext) => Promise<T>,
  options: RunPerServerBudgetedOptions<T> = {},
): Promise<PerServerBudgetedResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PER_SERVER_TIMEOUT_MS;
  const attemptId = options.attemptId ?? 1;
  const isCurrent = options.isCurrent ?? (() => true);
  const onlySet = options.onlySourceIds
    ? new Set(options.onlySourceIds)
    : null;

  const results: Record<string, T> = { ...(options.previousResults ?? {}) };
  const statuses: Record<string, ServerFetchStatus> = { ...(options.previousStatuses ?? {}) };

  const targetsToRun = onlySet
    ? targets.filter((t) => onlySet.has(t.sourceId))
    : targets;

  for (const target of targetsToRun) {
    statuses[target.sourceId] = {
      sourceId: target.sourceId,
      sourceName: target.sourceName,
      serverKind: target.serverKind,
      status: "loading",
      attemptId,
    };
  }

  const buildSnapshot = (): PerServerBudgetedResult<T> => {
    const succeededIds: string[] = [];
    const failedIds: string[] = [];
    const timedOutIds: string[] = [];
    for (const target of targets) {
      const st = statuses[target.sourceId];
      if (!st) continue;
      if (st.status === "ready") succeededIds.push(target.sourceId);
      else if (st.status === "timeout") timedOutIds.push(target.sourceId);
      else if (st.status === "failed") failedIds.push(target.sourceId);
    }
    return {
      statuses: { ...statuses },
      results: { ...results },
      succeededIds,
      failedIds,
      timedOutIds,
    };
  };

  await Promise.all(
    targetsToRun.map(async (target) => {
      const deadlineMs = Date.now() + timeoutMs;
      const ctx: PerServerBudgetedContext = {
        attemptId,
        deadlineMs,
        remainingMs: () => Math.max(0, deadlineMs - Date.now()),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const value = await Promise.race<T>([
          fn(target, ctx),
          new Promise<T>((_, reject) => {
            timer = setTimeout(() => reject(new ServerTimeoutError(timeoutMs)), timeoutMs);
          }),
        ]);
        if (!isCurrent()) return;
        results[target.sourceId] = value;
        statuses[target.sourceId] = {
          sourceId: target.sourceId,
          sourceName: target.sourceName,
          serverKind: target.serverKind,
          status: "ready",
          attemptId,
        };
      } catch (err) {
        if (!isCurrent()) return;
        const isTimeout = err instanceof ServerTimeoutError;
        statuses[target.sourceId] = {
          sourceId: target.sourceId,
          sourceName: target.sourceName,
          serverKind: target.serverKind,
          status: isTimeout ? "timeout" : "failed",
          attemptId,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (!isCurrent()) return;
      options.onServerSettled?.(target, statuses[target.sourceId]!, buildSnapshot());
    }),
  );

  return buildSnapshot();
}
