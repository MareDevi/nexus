import {
  sourceItemKey,
  type CatalogPage,
  type LibrarySortKey,
  type MediaCard,
  type MergedWorkSource,
  type SourceItemRef,
} from "../../sources/catalog";
import {
  computeWorkMergeKey,
  hasConflictingProviderIds,
  type ServerSearchTarget,
} from "../search/aggregate";
import {
  DEFAULT_PER_SERVER_TIMEOUT_MS,
  parseIsoTimestamp,
  runPerServerBudgeted,
  type PerServerBudgetedContext,
} from "./aggregateHome";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { SourceIdentity } from "../../sources/catalog";
import type { ServerFetchStatus } from "./browseScope";

export interface LibraryRawEntry {
  key: string;
  item: EmbyMediaItem;
  identity: SourceIdentity;
  accountGeneration: number;
}

export interface ServerLibraryPage extends CatalogPage<MediaCard> {
  rawEntries?: LibraryRawEntry[];
}

export interface MultiServerPaginatorState {
  cursors: Record<string, string | null>;
  exhausted: Record<string, boolean>;
  buffers: Record<string, MediaCard[]>;
  emittedKeys: Set<string>;
  emittedProviderIdsByKey: Map<string, Array<Record<string, string> | undefined>>;
  emittedCardsByKey: Map<string, MediaCard[]>;
  emittedSourceItems: Set<string>;
  serverStatuses: Record<string, ServerFetchStatus>;
  sortBy: LibrarySortKey;
  attemptId: number;
}

export function createPaginatorState(
  targets: ServerSearchTarget[],
  sortBy: LibrarySortKey,
): MultiServerPaginatorState {
  const cursors: Record<string, string | null> = {};
  const exhausted: Record<string, boolean> = {};
  const buffers: Record<string, MediaCard[]> = {};
  const serverStatuses: Record<string, ServerFetchStatus> = {};

  for (const target of targets) {
    cursors[target.sourceId] = null;
    exhausted[target.sourceId] = false;
    buffers[target.sourceId] = [];
    serverStatuses[target.sourceId] = {
      sourceId: target.sourceId,
      sourceName: target.sourceName,
      serverKind: target.serverKind,
      status: "loading",
      attemptId: 0,
    };
  }

  return {
    cursors,
    exhausted,
    buffers,
    emittedKeys: new Set(),
    emittedProviderIdsByKey: new Map(),
    emittedCardsByKey: new Map(),
    emittedSourceItems: new Set(),
    serverStatuses,
    sortBy,
    attemptId: 0,
  };
}

function compareNullableNumberDesc(a: number | null | undefined, b: number | null | undefined): number {
  const hasA = typeof a === "number" && Number.isFinite(a);
  const hasB = typeof b === "number" && Number.isFinite(b);
  if (hasA && hasB) return b - a;
  if (hasA) return -1;
  if (hasB) return 1;
  return 0;
}

export function compareCardsBySortKey(
  a: MediaCard,
  b: MediaCard,
  sortBy: LibrarySortKey,
): number {
  let primary = 0;
  switch (sortBy) {
    case "DateCreated":
      primary = compareNullableNumberDesc(
        parseIsoTimestamp(a.dateCreated),
        parseIsoTimestamp(b.dateCreated),
      );
      break;
    case "CommunityRating":
      primary = compareNullableNumberDesc(a.rating, b.rating);
      break;
    case "ProductionYear":
      primary = compareNullableNumberDesc(a.year, b.year);
      break;
    case "SortName":
      primary = a.title.toLowerCase().localeCompare(b.title.toLowerCase());
      break;
  }
  if (primary !== 0) return primary;

  const srcA = a.sourceId ?? "";
  const srcB = b.sourceId ?? "";
  if (srcA !== srcB) return srcA < srcB ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function tagPageCard(card: MediaCard, target: ServerSearchTarget): MediaCard {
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

export type FetchServerPageFn = (
  target: ServerSearchTarget,
  cursor: string | null,
  ctx: PerServerBudgetedContext,
) => Promise<ServerLibraryPage>;

export interface FetchAggregatedPageOptions {
  timeoutMs?: number;
  activeServerId?: string | null;
  isCurrent?: () => boolean;
}

export interface AggregatedPageResult {
  items: MediaCard[];
  hasMore: boolean;
  statuses: ServerFetchStatus[];
  rawEntries: LibraryRawEntry[];
  updatedItems: MediaCard[];
}

function isServerBlocked(status?: ServerFetchStatus): boolean {
  return status?.status === "failed" || status?.status === "timeout";
}

function isDuplicateCard(state: MultiServerPaginatorState, card: MediaCard): boolean {
  if (card.sourceRef && state.emittedSourceItems.has(sourceItemKey(card.sourceRef))) {
    return true;
  }
  const key = computeWorkMergeKey(card);
  if (!state.emittedKeys.has(key)) return false;
  const seenProviders = state.emittedProviderIdsByKey.get(key) ?? [];
  return seenProviders.some((prev) => !hasConflictingProviderIds(prev, card.providerIds));
}

function recordEmittedCard(state: MultiServerPaginatorState, card: MediaCard): void {
  if (card.sourceRef) {
    state.emittedSourceItems.add(sourceItemKey(card.sourceRef));
  }
  const key = computeWorkMergeKey(card);
  state.emittedKeys.add(key);
  const seenProviders = state.emittedProviderIdsByKey.get(key) ?? [];
  seenProviders.push(card.providerIds);
  state.emittedProviderIdsByKey.set(key, seenProviders);
}

async function refillEmptyBuffers(
  state: MultiServerPaginatorState,
  targets: ServerSearchTarget[],
  fetchPage: FetchServerPageFn,
  options: FetchAggregatedPageOptions,
): Promise<{ ok: boolean; rawEntries: LibraryRawEntry[] }> {
  const isCurrent = options.isCurrent ?? (() => true);
  const needRefill = targets.filter((t) => {
    const id = t.sourceId;
    if (state.exhausted[id]) return false;
    if ((state.buffers[id]?.length ?? 0) > 0) return false;
    if (isServerBlocked(state.serverStatuses[id])) return false;
    return true;
  });

  if (needRefill.length === 0) return { ok: true, rawEntries: [] };

  state.attemptId += 1;
  const attemptId = state.attemptId;
  const res = await runPerServerBudgeted(
    targets,
    async (target, ctx) => {
      const cursor = state.cursors[target.sourceId] ?? null;
      return fetchPage(target, cursor, ctx);
    },
    {
      timeoutMs: options.timeoutMs ?? DEFAULT_PER_SERVER_TIMEOUT_MS,
      attemptId,
      isCurrent,
      previousStatuses: state.serverStatuses,
      onlySourceIds: needRefill.map((t) => t.sourceId),
    },
  );

  if (!isCurrent() || state.attemptId !== attemptId) {
    return { ok: false, rawEntries: [] };
  }

  const rawEntries: LibraryRawEntry[] = [];
  for (const target of needRefill) {
    const id = target.sourceId;
    const status = res.statuses[id];
    if (status) {
      state.serverStatuses[id] = status;
    }
    if (status?.status === "ready" && status.attemptId === attemptId) {
      const page = res.results[id];
      if (page) {
        if (page.rawEntries?.length) rawEntries.push(...page.rawEntries);
        const taggedItems = page.items.map((item) => tagPageCard(item, target));
        state.buffers[id] = [...(state.buffers[id] ?? []), ...taggedItems];
        state.cursors[id] = page.nextCursor;
        if (!page.nextCursor || taggedItems.length === 0) {
          state.exhausted[id] = true;
        }
      } else {
        state.exhausted[id] = true;
      }
    }
  }

  return { ok: true, rawEntries };
}

function computeHasMore(
  state: MultiServerPaginatorState,
  targets: ServerSearchTarget[],
): boolean {
  return targets.some((t) => {
    const id = t.sourceId;
    if (isServerBlocked(state.serverStatuses[id])) return false;
    return (state.buffers[id]?.length ?? 0) > 0 || !state.exhausted[id];
  });
}

function listStatuses(
  state: MultiServerPaginatorState,
  targets: ServerSearchTarget[],
): ServerFetchStatus[] {
  return targets
    .map((t) => state.serverStatuses[t.sourceId])
    .filter((st): st is ServerFetchStatus => Boolean(st));
}

/**
 * Fetches the next page of merged, deduplicated items across multiple servers using
 * merge-head comparison with 4s per-server timeout isolation.
 */
export async function fetchNextAggregatedPage(
  state: MultiServerPaginatorState,
  targets: ServerSearchTarget[],
  fetchPage: FetchServerPageFn,
  pageSize: number,
  options: FetchAggregatedPageOptions = {},
): Promise<AggregatedPageResult> {
  const isCurrent = options.isCurrent ?? (() => true);
  const collected: MediaCard[] = [];
  const acceptedRawEntries: LibraryRawEntry[] = [];
  const updatedItems: MediaCard[] = [];

  while (collected.length < pageSize) {
    const refill = await refillEmptyBuffers(state, targets, fetchPage, options);
    if (refill.rawEntries.length > 0) acceptedRawEntries.push(...refill.rawEntries);
    if (!refill.ok || !isCurrent()) {
      return {
        items: [],
        hasMore: false,
        statuses: listStatuses(state, targets),
        rawEntries: [],
        updatedItems: [],
      };
    }

    let winnerTarget: ServerSearchTarget | null = null;
    let winnerCard: MediaCard | null = null;

    for (const target of targets) {
      const buf = state.buffers[target.sourceId];
      if (!buf || buf.length === 0) continue;
      const head = buf[0]!;
      if (
        !winnerCard ||
        compareCardsBySortKey(head, winnerCard, state.sortBy) < 0
      ) {
        winnerCard = head;
        winnerTarget = target;
      }
    }

    if (!winnerTarget || !winnerCard) {
      break;
    }

    state.buffers[winnerTarget.sourceId]!.shift();

    const sourceEntry: MergedWorkSource = {
      sourceId: winnerTarget.sourceId,
      sourceName: winnerTarget.sourceName,
      serverKind: winnerTarget.serverKind,
      userId: winnerTarget.userId,
      itemId: winnerCard.id,
    };

    if (isDuplicateCard(state, winnerCard)) {
      const key = computeWorkMergeKey(winnerCard);
      const existing = (state.emittedCardsByKey.get(key) ?? []).find(
        (card) => !hasConflictingProviderIds(card.providerIds, winnerCard!.providerIds),
      );
      if (existing) {
        const sources = existing.mergedSources ?? [];
        const token = sourceItemKey(sourceEntry);
        if (!sources.some((s) => sourceItemKey(s) === token)) {
          const nextSources = [...sources, sourceEntry];
          existing.mergedSources = nextSources;
          updatedItems.push({ ...existing, mergedSources: nextSources });
        }
      }
      continue;
    }

    recordEmittedCard(state, winnerCard);
    const cardWithSources: MediaCard = {
      ...winnerCard,
      mergedSources: winnerCard.mergedSources?.length ? winnerCard.mergedSources : [sourceEntry],
    };
    collected.push(cardWithSources);
    const key = computeWorkMergeKey(cardWithSources);
    const existingGroup = state.emittedCardsByKey.get(key) ?? [];
    existingGroup.push(cardWithSources);
    state.emittedCardsByKey.set(key, existingGroup);
  }

  return {
    items: collected,
    hasMore: computeHasMore(state, targets),
    statuses: listStatuses(state, targets),
    rawEntries: acceptedRawEntries,
    updatedItems,
  };
}

/**
 * Retries only failed/timed-out servers without clearing already-emitted cards or
 * succeeded servers' buffers/cursors.
 */
export async function retryFailedServers(
  state: MultiServerPaginatorState,
  targets: ServerSearchTarget[],
  fetchPage: FetchServerPageFn,
  pageSize: number,
  options: FetchAggregatedPageOptions = {},
): Promise<AggregatedPageResult> {
  let anyFailed = false;
  for (const target of targets) {
    const st = state.serverStatuses[target.sourceId];
    if (isServerBlocked(st)) {
      anyFailed = true;
      state.serverStatuses[target.sourceId] = {
        ...st!,
        status: "loading",
        error: undefined,
      };
    }
  }
  if (!anyFailed) {
    return {
      items: [],
      hasMore: computeHasMore(state, targets),
      statuses: listStatuses(state, targets),
      rawEntries: [],
      updatedItems: [],
    };
  }
  return fetchNextAggregatedPage(state, targets, fetchPage, pageSize, options);
}
