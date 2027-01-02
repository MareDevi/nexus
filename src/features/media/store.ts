import {
  sourceItemKey,
  type Catalog,
  type CatalogPage,
  type MediaCard,
  type MergedWorkSource,
  type SourceIdentity,
} from "../../sources/catalog";
import {
  readCatalogHomeErrors,
  type CatalogHomeErrors,
} from "../../sources/emby/catalog";
import { sources as sourceAdapters } from "../../sources";
import { nextSession, record } from "../../lib/diagnostics";
import { batch, signal } from "nsh";
import { resolveDetailTarget } from "../detail/episodeDetailTarget";
import { t } from "nsh/i18n";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { snapshotKey, invalidateSnapshots } from "../../lib/emby/snapshots";
import {
  activeLibraryViews,
  activeVideoLibraryViews,
  activeServer,
  deviceIdSignal,
  deviceNameSignal,
  isMusicLibraryView,
  savedServers,
  serverToken,
} from "../../lib/emby/store";
import {
  isSourceSessionAlive,
  openCatalogForSource,
  resolveSourceSession,
  type ResolvedSourceSession,
} from "../../lib/emby/sourceSession";
import type { EmbyMediaItem, LibrarySortKey } from "../../lib/emby/media";
import { resolveServerKind, type EmbyLibraryView, type EmbyServerConfig } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import {
  computeWorkMergeKey,
  hasConflictingProviderIds,
  runAggregatedSearch,
  type ServerSearchTarget,
} from "../search/aggregate";
import type { DetailPeerEntry } from "../detail/crossServerVersions";
import {
  loadDetailTrackerStatuses,
  syncPlaybackProgressToTrackers,
  resetDetailTrackers,
} from "../../lib/trackers/store";
import { LruSwrCache, parseJsonSafe } from "./cache";
import { FavoriteWriteQueue, type FavoriteToggleResult } from "./favoriteQueue";
import { homeSnapshotCacheTtl, loadShelvesInBatches, splitShelfBatches } from "./homeBatch";
import {
  activeHiddenHomeLibraryIds,
  multiServerBrowseEnabled,
  onMultiServerBrowseToggle,
} from "../../lib/config";
import {
  browseScopeGeneration,
  effectiveBrowseScope,
  type ServerFetchStatus,
} from "./browseScope";
import {
  DEFAULT_PER_SERVER_TIMEOUT_MS,
  buildSmartCategoryShelves,
  mergeLatestCards,
  mergeNextUpCards,
  mergeResumeCards,
  parseIsoTimestamp,
  runPerServerBudgeted,
  type SmartCategoryShelf,
} from "./aggregateHome";
import { manualCategoryOverrides } from "./catalogPreferences";
import type { SmartCategory } from "./classification";
import {
  createPaginatorState,
  fetchNextAggregatedPage,
  retryFailedServers,
  type AggregatedPageResult,
  type LibraryRawEntry,
  type MultiServerPaginatorState,
  type ServerLibraryPage,
} from "./aggregateCatalog";

export type { FavoriteToggleResult };
export { activeVideoLibraryViews, hasAnyVideoLibrary } from "../../lib/emby/store";

export interface LibraryShelf {
  view: EmbyLibraryView;
  items: EmbyMediaItem[];
}

const MUSIC_MEDIA_TYPES: Record<string, true> = {
  Audio: true,
  MusicAlbum: true,
  MusicArtist: true,
  MusicGenre: true,
  AudioBook: true,
  Playlist: true,
  MusicVideo: true,
};

function videoMediaItems(items: EmbyMediaItem[]): EmbyMediaItem[] {
  return items.filter((item) => MUSIC_MEDIA_TYPES[item.Type] !== true);
}

function videoHomeShelves(shelves: LibraryShelf[]): LibraryShelf[] {
  return shelves
    .filter((shelf) => !isMusicLibraryView(shelf.view))
    .map((shelf) => ({ view: shelf.view, items: videoMediaItems(shelf.items) }))
    .filter((shelf) => shelf.items.length > 0);
}

interface HomeSnapshot {
  views: EmbyLibraryView[];
  resume: EmbyMediaItem[];
  nextUp: EmbyMediaItem[];
  latest: EmbyMediaItem[];
  shelves: LibraryShelf[];
}

type LibrarySnapshot = CatalogPage<EmbyMediaItem>;
type Feed = "library" | "favorites";
type PageState = { cursor: string | null; status: "idle" | "loading" | "failed" };
const initialPage: PageState = { cursor: null, status: "idle" };
export const pages = {
  library: signal<PageState>(initialPage),
  favorites: signal<PageState>(initialPage),
};

interface DetailSnapshot {
  item: EmbyMediaItem;
  episodes: EmbyMediaItem[];
  similar: EmbyMediaItem[];
  episodesLoaded?: boolean;
  similarLoaded?: boolean;
}

export interface HomeColumnError {
  sourceId: string;
  sourceName: string;
  column: string;
  message: string;
}

export const resumeItems = signal<EmbyMediaItem[]>([]);
export const nextUpItems = signal<EmbyMediaItem[]>([]);
export const latestItems = signal<EmbyMediaItem[]>([]);
export const homeShelves = signal<LibraryShelf[]>([]);
export const libraryItems = signal<EmbyMediaItem[]>([]);
export const libraryTotalCount = signal<number | undefined>(undefined);
export const selectedLibraryId = signal<string>("");
export const selectedSmartCategory = signal<SmartCategory | "all">("all");
export const librarySortBy = signal<LibrarySortKey>("DateCreated");
export const libraryUnwatchedOnly = signal<boolean>(false);

export const homeServerStatuses = signal<ServerFetchStatus[]>([]);
export const homeColumnErrors = signal<HomeColumnError[]>([]);
export const libraryServerStatuses = signal<ServerFetchStatus[]>([]);
export const aggregatedHomeCards = signal<{
  resume: MediaCard[];
  nextUp: MediaCard[];
  latest: MediaCard[];
  categoryShelves: SmartCategoryShelf[];
} | null>(null);
export const aggregatedLibraryCards = signal<MediaCard[] | null>(null);

export const favoriteItems = signal<EmbyMediaItem[]>([]);
export const detailActions = signal({ favorite: false, played: false });
export const detailSource = signal<SourceIdentity | null>(null);
export const detailItem = signal<EmbyMediaItem | null>(null);
export const detailFocusEpisodeId = signal<string | null>(null);
export const detailEpisodes = signal<EmbyMediaItem[]>([]);
export const detailEpisodesLoading = signal<boolean>(false);
export const detailEpisodesError = signal<string | null>(null);
export const detailSimilar = signal<EmbyMediaItem[]>([]);
export const detailSimilarLoading = signal<boolean>(false);
export const detailSimilarError = signal<string | null>(null);
export const detailMergedSources = signal<MergedWorkSource[]>([]);
export const detailPeerEntries = signal<DetailPeerEntry[]>([]);
export const detailPeersLoading = signal<boolean>(false);

type MediaCatalog = Catalog<EmbyMediaItem, EmbyLibraryView>;
type MediaCatalogOpener = (resolved: ResolvedSourceSession) => MediaCatalog | null;

let catalogOpener: MediaCatalogOpener = (resolved) => openCatalogForSource(resolved.identity);

export function setMediaCatalogOpenerForTest(opener: MediaCatalogOpener): void {
  catalogOpener = opener;
}

export function resetMediaCatalogOpenerForTest(): void {
  catalogOpener = (resolved) => openCatalogForSource(resolved.identity);
}

function activeCatalog(): MediaCatalog | null {
  const server = activeServer();
  if (!server) return null;
  const resolved = resolveSourceSession({ sourceId: server.id, userId: server.userId });
  return resolved ? catalogOpener(resolved) : null;
}

function resolveTargetSession(targetSource?: SourceIdentity): ResolvedSourceSession | null {
  if (targetSource) {
    return resolveSourceSession({
      sourceId: targetSource.sourceId,
      userId: targetSource.userId,
    });
  }
  const active = activeServer();
  if (!active) return null;
  return resolveSourceSession({
    sourceId: active.id,
    userId: active.userId,
  });
}

function isSameServerAccount(
  server: EmbyServerConfig | null | undefined,
  identity: Pick<SourceIdentity, "sourceId" | "userId">,
): boolean {
  return Boolean(server && server.id === identity.sourceId && server.userId === identity.userId);
}

function matchesCardSource(
  card: MediaCard,
  itemId: string,
  identity: Pick<SourceIdentity, "sourceId" | "userId">,
): boolean {
  if (card.id !== itemId) return false;
  if (card.sourceRef) {
    return card.sourceRef.sourceId === identity.sourceId && card.sourceRef.userId === identity.userId;
  }
  if (card.sourceId) {
    return card.sourceId === identity.sourceId && (!card.userId || card.userId === identity.userId);
  }
  return true;
}

export const showHomeSkeleton = signal<boolean>(false);
export const showLibrarySkeleton = signal<boolean>(false);
export const showDetailSkeleton = signal<boolean>(false);
export const showSearchSkeleton = signal<boolean>(false);
export const searchScope = signal<"all" | "current">("all");
export const searchResults = signal<{ query: string; items: MediaCard[] } | null>(null);

// L1 in-memory SWR caches (stale thresholds: 30s home/detail/favorites, 60s library grids)
const homeCache = new LruSwrCache<HomeSnapshot>(4, 30_000);
const libraryCache = new LruSwrCache<LibrarySnapshot>(32, 60_000);
const favoritesCache = new LruSwrCache<LibrarySnapshot>(4, 30_000);
const detailCache = new LruSwrCache<DetailSnapshot>(60, 30_000);
const peerDetailCache = new LruSwrCache<{ item: EmbyMediaItem; episodes: EmbyMediaItem[] }>(60, 60_000);

let homeRequest = 0;
const requests = { library: 0, favorites: 0 };

interface ServerHomeBatch {
  target: ServerSearchTarget;
  identity: SourceIdentity;
  accountGeneration: number;
  resume: MediaCard[];
  nextUp: MediaCard[];
  latest: MediaCard[];
  catalogSample: MediaCard[];
  rawItems: Map<string, EmbyMediaItem>;
  errors?: CatalogHomeErrors;
}

let aggregatedHomeTargets: ServerSearchTarget[] = [];
let aggregatedHomeResults: Record<string, ServerHomeBatch> = {};
let aggregatedHomeStatuses: Record<string, ServerFetchStatus> = {};
let aggregatedHomeRawItems = new Map<string, EmbyMediaItem>();
let aggregatedLibraryRawItems = new Map<string, EmbyMediaItem>();
let aggregatedHomeAttemptId = 0;
let libraryPaginator: MultiServerPaginatorState | null = null;
let libraryPaginatorTargets: ServerSearchTarget[] = [];

function clearAggregatedBrowseState(): void {
  aggregatedHomeTargets = [];
  aggregatedHomeResults = {};
  aggregatedHomeStatuses = {};
  aggregatedHomeRawItems = new Map();
  aggregatedLibraryRawItems = new Map();
  libraryPaginator = null;
  libraryPaginatorTargets = [];
  homeServerStatuses.set([]);
  homeColumnErrors.set([]);
  libraryServerStatuses.set([]);
  aggregatedHomeCards.set(null);
  aggregatedLibraryCards.set(null);
}

onMultiServerBrowseToggle((enabled) => {
  homeRequest++;
  requests.library++;
  clearAggregatedBrowseState();
  if (!enabled) {
    selectedSmartCategory.set("all");
  }
  showHomeSkeleton.set(false);
  showLibrarySkeleton.set(false);
  pages.library.set(initialPage);
});

function getAuthenticatedTargets(): ServerSearchTarget[] {
  return savedServers()
    .filter((s) => Boolean(serverToken(s)))
    .map((s) => ({
      sourceId: s.id,
      sourceName: s.name,
      serverKind: resolveServerKind(s),
      userId: s.userId,
    }));
}

function isMultiServerAllBrowse(): boolean {
  return (
    multiServerBrowseEnabled() &&
    effectiveBrowseScope().mode === "all" &&
    getAuthenticatedTargets().length > 1
  );
}

async function fetchServerHomeBatch(target: ServerSearchTarget): Promise<ServerHomeBatch> {
  const resolved = resolveSourceSession({
    sourceId: target.sourceId,
    userId: target.userId,
  });
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog) {
    throw new Error(t("source.failed"));
  }
  const rawHome = await catalog.home([]);
  const errors = readCatalogHomeErrors(rawHome);
  const adapter = sourceAdapters[target.serverKind];
  const home = {
    resume: videoMediaItems(rawHome.resume),
    nextUp: videoMediaItems(rawHome.nextUp),
    latest: videoMediaItems(rawHome.latest),
  };
  const rawItems = new Map<string, EmbyMediaItem>();
  const recordRaw = (items: EmbyMediaItem[]) => {
    for (const item of items) {
      rawItems.set(sourceItemKey({ ...resolved.identity, itemId: item.Id }), item);
    }
  };
  recordRaw(home.resume);
  recordRaw(home.nextUp);
  recordRaw(home.latest);
  const toCards = (items: EmbyMediaItem[]) =>
    items.map((item) => adapter.card(resolved.routeUrl, item, resolved.identity));
  const latest = toCards(home.latest);
  return {
    target,
    identity: resolved.identity,
    accountGeneration: resolved.accountGeneration,
    resume: toCards(home.resume),
    nextUp: toCards(home.nextUp),
    latest,
    catalogSample: latest,
    rawItems,
    errors,
  };
}

function refreshCatalogSamples(targets: ServerSearchTarget[], current: () => boolean): void {
  for (const target of targets) {
    void (async () => {
      const resolved = resolveSourceSession({
        sourceId: target.sourceId,
        userId: target.userId,
      });
      const catalog = resolved ? catalogOpener(resolved) : null;
      if (!resolved || !catalog) return;
      try {
        const page = await catalog.list({ sortBy: "DateCreated", cursor: "0" });
        if (!current() || !isSourceSessionAlive(resolved.identity, resolved.accountGeneration)) return;
        const batch = aggregatedHomeResults[target.sourceId];
        if (!batch || batch.target.userId !== target.userId) return;
        const items = videoMediaItems(page.items);
        for (const item of items) {
          batch.rawItems.set(sourceItemKey({ ...resolved.identity, itemId: item.Id }), item);
        }
        const adapter = sourceAdapters[target.serverKind];
        batch.catalogSample = items.map((item) =>
          adapter.card(resolved.routeUrl, item, resolved.identity),
        );
        applyAggregatedHomeSnapshot(
          aggregatedHomeTargets,
          aggregatedHomeResults,
          aggregatedHomeStatuses,
          activeServer()?.id ?? null,
        );
      } catch {
        // Optional category sample failure never blocks or fails the core home columns.
      }
    })();
  }
}

function collectHomeColumnErrors(
  targets: ServerSearchTarget[],
  results: Record<string, ServerHomeBatch>,
): HomeColumnError[] {
  const errors: HomeColumnError[] = [];
  for (const target of targets) {
    const batch = results[target.sourceId];
    if (!batch || !isSourceSessionAlive(batch.identity, batch.accountGeneration)) continue;
    const batchErrors = batch.errors;
    if (!batchErrors) continue;
    if (batchErrors.resume) {
      errors.push({ sourceId: target.sourceId, sourceName: target.sourceName, column: "resume", message: batchErrors.resume });
    }
    if (batchErrors.nextUp) {
      errors.push({ sourceId: target.sourceId, sourceName: target.sourceName, column: "nextUp", message: batchErrors.nextUp });
    }
    if (batchErrors.latest) {
      errors.push({ sourceId: target.sourceId, sourceName: target.sourceName, column: "latest", message: batchErrors.latest });
    }
    for (const [viewId, message] of Object.entries(batchErrors.shelves ?? {})) {
      errors.push({
        sourceId: target.sourceId,
        sourceName: target.sourceName,
        column: `shelf:${viewId}`,
        message,
      });
    }
  }
  return errors;
}

function applyAggregatedHomeSnapshot(
  targets: ServerSearchTarget[],
  results: Record<string, ServerHomeBatch>,
  statuses: Record<string, ServerFetchStatus>,
  activeId: string | null,
): void {
  const resumeBatches: Array<{ target: ServerSearchTarget; items: MediaCard[] }> = [];
  const nextUpBatches: Array<{ target: ServerSearchTarget; items: MediaCard[] }> = [];
  const latestBatches: Array<{ target: ServerSearchTarget; items: MediaCard[] }> = [];
  const poolBatches: Array<{ target: ServerSearchTarget; items: MediaCard[] }> = [];
  const nextRawItems = new Map<string, EmbyMediaItem>();

  for (const target of targets) {
    const batch = results[target.sourceId];
    if (!batch || !isSourceSessionAlive(batch.identity, batch.accountGeneration)) continue;
    resumeBatches.push({ target, items: batch.resume });
    nextUpBatches.push({ target, items: batch.nextUp });
    latestBatches.push({ target, items: batch.latest });
    poolBatches.push({ target, items: [...batch.latest, ...batch.catalogSample] });
    for (const [key, item] of batch.rawItems) {
      nextRawItems.set(key, item);
    }
  }
  aggregatedHomeRawItems = nextRawItems;
  homeColumnErrors.set(collectHomeColumnErrors(targets, results));

  const resume = mergeResumeCards(resumeBatches, { activeServerId: activeId });
  const nextUp = mergeNextUpCards(nextUpBatches, resume, activeId);
  const latest = mergeLatestCards(latestBatches, activeId);
  const mergedPool = mergeLatestCards(poolBatches, activeId);
  const categoryShelves = buildSmartCategoryShelves(mergedPool, {
    manualOverrides: manualCategoryOverrides(),
  });
  aggregatedHomeCards.set({ resume, nextUp, latest, categoryShelves });
  homeServerStatuses.set(
    targets
      .map((t) => statuses[t.sourceId])
      .filter((st): st is ServerFetchStatus => Boolean(st)),
  );
}

async function fetchServerLibraryPage(
  target: ServerSearchTarget,
  cursor: string | null,
): Promise<ServerLibraryPage> {
  const resolved = resolveSourceSession({
    sourceId: target.sourceId,
    userId: target.userId,
  });
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog) {
    throw new Error(t("source.failed"));
  }
  const page = await catalog.list({
    sortBy: librarySortBy(),
    unwatchedOnly: libraryUnwatchedOnly(),
    cursor: cursor ?? undefined,
  });
  const adapter = sourceAdapters[target.serverKind];
  const items = videoMediaItems(page.items);
  const rawEntries: LibraryRawEntry[] = items.map((item) => ({
    key: sourceItemKey({ ...resolved.identity, itemId: item.Id }),
    item,
    identity: resolved.identity,
    accountGeneration: resolved.accountGeneration,
  }));
  return {
    items: items.map((item) => adapter.card(resolved.routeUrl, item, resolved.identity)),
    totalCount: page.totalCount,
    nextCursor: page.nextCursor,
    rawEntries,
  };
}

function commitAcceptedRawEntries(entries: LibraryRawEntry[], paginator: MultiServerPaginatorState): void {
  if (libraryPaginator !== paginator) return;
  for (const entry of entries) {
    if (!isSourceSessionAlive(entry.identity, entry.accountGeneration)) continue;
    aggregatedLibraryRawItems.set(entry.key, entry.item);
  }
}

function resetPages(): void {
  for (const feed of ["library", "favorites"] as const) {
    requests[feed]++;
    pages[feed].set(initialPage);
  }
}
let detailRequest = 0;
let searchRequest = 0;

const favoriteQueue = new FavoriteWriteQueue();

export const browsePosition = {
  home: 0,
  library: 0,
  favorites: 0,
  hero: 0,
  shelves: new Map<string, number>(),
};

export function resetMediaCaches(): void {
  browsePosition.home = browsePosition.library = browsePosition.favorites = browsePosition.hero = 0;
  browsePosition.shelves.clear();
  favoriteQueue.clear();
  homeRequest++;
  detailRequest++;
  homeCache.clear();
  libraryCache.clear();
  favoritesCache.clear();
  detailCache.clear();
  peerDetailCache.clear();
  batch(() => {
    resetPages();
    clearAggregatedBrowseState();
    cancelGlobalSearch();
    resetDetailTrackers();
    detailActions.set({ favorite: false, played: false });
    detailSource.set(null);
    detailItem.set(null);
    detailEpisodes.set([]);
    detailEpisodesLoading.set(false);
    detailEpisodesError.set(null);
    detailSimilar.set([]);
    detailSimilarLoading.set(false);
    detailSimilarError.set(null);
    detailMergedSources.set([]);
    detailPeerEntries.set([]);
    detailPeersLoading.set(false);
    selectedLibraryId.set("");
    selectedSmartCategory.set("all");
    libraryTotalCount.set(undefined);
    librarySortBy.set("DateCreated");
    libraryUnwatchedOnly.set(false);
    showHomeSkeleton.set(false);
    showLibrarySkeleton.set(false);
    showDetailSkeleton.set(false);
    resumeItems.set([]);
    nextUpItems.set([]);
    latestItems.set([]);
    homeShelves.set([]);
    libraryItems.set([]);
    favoriteItems.set([]);
  });
}

/**
 * Vibe Design Tips 017 — 300ms Rule:
 * Only show Skeleton when there is NO cached content and loading exceeds 300ms.
 */
async function withDelayedSkeleton<T>(
  skeletonSignal: { set(v: boolean): void },
  showSkeletonIfSlow: boolean,
  current: () => boolean,
  task: () => Promise<T>,
): Promise<T> {
  if (!showSkeletonIfSlow) {
    return task();
  }
  let shown = false;
  const timer = setTimeout(() => {
    if (!current()) return;
    shown = true;
    skeletonSignal.set(true);
  }, 300);

  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (shown && current()) {
      skeletonSignal.set(false);
    }
  }
}

function applyHomeSnapshot(snap: HomeSnapshot): void {
  batch(() => {
    if (snap.views.length > 0) activeLibraryViews.set(snap.views);
    resumeItems.set(videoMediaItems(snap.resume));
    nextUpItems.set(videoMediaItems(snap.nextUp));
    latestItems.set(videoMediaItems(snap.latest));
    homeShelves.set(videoHomeShelves(snap.shelves));
  });
}

function invalidateLists(server: EmbyServerConfig): void {
  invalidateSnapshots(server);
  if (activeServer()?.id !== server.id) return;
  showHomeSkeleton.set(false);
  showLibrarySkeleton.set(false);
  homeCache.clear();
  libraryCache.clear();
  favoritesCache.clear();
}

function applyAggregatedLibraryPage(
  existing: MediaCard[] | null,
  res: AggregatedPageResult,
  append: boolean,
): MediaCard[] {
  let cards = append ? [...(existing ?? []), ...res.items] : res.items;
  if (res.updatedItems.length > 0) {
    const patches = new Map<string, MediaCard>();
    for (const patch of res.updatedItems) {
      const key = patch.sourceRef
        ? sourceItemKey(patch.sourceRef)
        : `${patch.sourceId ?? ""}:${patch.userId ?? ""}:${patch.id}`;
      patches.set(key, patch);
    }
    cards = cards.map((card) => {
      const key = card.sourceRef
        ? sourceItemKey(card.sourceRef)
        : `${card.sourceId ?? ""}:${card.userId ?? ""}:${card.id}`;
      const patch = patches.get(key);
      return patch ? { ...card, mergedSources: patch.mergedSources } : card;
    });
  }
  return cards;
}

function readSnapshot<T>(key: string): T | null {
  const snapshot = parseJsonSafe<{ key: string; data: T }>(CacheStore.readCache(key));
  return snapshot?.key === key ? snapshot.data : null;
}

function writeSnapshot<T>(key: string, data: T): void {
  CacheStore.writeCache(key, JSON.stringify({ key, data }));
}

export async function loadHomeFeed(force = false): Promise<void> {
  if (isMultiServerAllBrowse()) {
    const targets = getAuthenticatedTargets();
    const activeId = activeServer()?.id ?? null;
    const scopeGen = browseScopeGeneration();
    const request = ++homeRequest;
    const current = () =>
      request === homeRequest &&
      scopeGen === browseScopeGeneration() &&
      multiServerBrowseEnabled() &&
      effectiveBrowseScope().mode === "all";

    if (activeLibraryViews().length === 0) {
      const activeCatalogForViews = activeCatalog();
      if (activeCatalogForViews) {
        void activeCatalogForViews.collections()
          .then((views) => {
            if (current()) activeLibraryViews.set(views);
          })
          .catch(() => {});
      }
    }

    showHomeSkeleton.set(false);
    aggregatedHomeTargets = targets;
    aggregatedHomeResults = {};
    aggregatedHomeStatuses = {};
    aggregatedHomeAttemptId += 1;
    homeColumnErrors.set([]);

    const hasExisting = aggregatedHomeCards() !== null;
    homeServerStatuses.set(
      targets.map((target) => ({
        sourceId: target.sourceId,
        sourceName: target.sourceName,
        serverKind: target.serverKind,
        status: "loading",
        attemptId: aggregatedHomeAttemptId,
      })),
    );

    const sid = nextSession();
    const begin = Date.now();
    await withDelayedSkeleton(showHomeSkeleton, !hasExisting, current, async () => {
      const finalSnap = await runPerServerBudgeted(
        targets,
        (target) => fetchServerHomeBatch(target),
        {
          timeoutMs: DEFAULT_PER_SERVER_TIMEOUT_MS,
          attemptId: aggregatedHomeAttemptId,
          isCurrent: current,
          onServerSettled: (target, status, snap) => {
            if (!current() || status.attemptId !== aggregatedHomeAttemptId) return;
            aggregatedHomeResults = snap.results;
            aggregatedHomeStatuses = snap.statuses;
            applyAggregatedHomeSnapshot(targets, snap.results, snap.statuses, activeId);
            if (status.status === "ready") refreshCatalogSamples([target], current);
            showHomeSkeleton.set(false);
          },
        },
      );
      if (!current()) return;
      aggregatedHomeResults = finalSnap.results;
      aggregatedHomeStatuses = finalSnap.statuses;
      applyAggregatedHomeSnapshot(targets, finalSnap.results, finalSnap.statuses, activeId);
      record("library.refresh", sid, { ms: Date.now() - begin });
    });
    return;
  }

  aggregatedHomeCards.set(null);
  aggregatedHomeRawItems = new Map();
  homeServerStatuses.set([]);
  homeColumnErrors.set([]);

  const srv = activeServer();
  const request = ++homeRequest;
  const current = () => request === homeRequest && activeServer() === srv;
  showHomeSkeleton.set(false);
  homeColumnErrors.set([]);
  const catalog = activeCatalog();
  if (!srv || !catalog) return;

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = snapshotKey(srv, "home");
  let hasCache = false;

  const mem = homeCache.get(cacheKey);
  if (mem) {
    record("cache.memory", sid);
    applyHomeSnapshot(mem.data);
    hasCache = true;
    if (!force && !homeCache.isStale(cacheKey)) {
      return;
    }
  } else {
    const disk = readSnapshot<HomeSnapshot>(cacheKey);
    if (disk) {
      record("cache.disk", sid);
      applyHomeSnapshot(disk);
      // Mark disk snapshot as immediately stale so we revalidate silently in background
      homeCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  try {
    await withDelayedSkeleton(showHomeSkeleton, !hasCache, current, async () => {
      let views = activeLibraryViews();
      if (views.length === 0 || force) {
        views = await catalog.collections();
        if (!current()) return;
        activeLibraryViews.set(views);
      }

      const videoViews = activeVideoLibraryViews();
      const hiddenIds = activeHiddenHomeLibraryIds();
      const batches = splitShelfBatches(videoViews, hiddenIds, 6, 4);
      const firstViews = batches[0] ?? [];
      const remainingViews = batches.slice(1).flat();

      const hasRemaining = remainingViews.length > 0 && Boolean(catalog.shelf);
      const rawHome = await catalog.home(firstViews);
      if (!current()) return;
      const homeErrors = readCatalogHomeErrors(rawHome);
      const columnErrors: HomeColumnError[] = [];
      if (homeErrors) {
        const sourceId = srv.id;
        const sourceName = srv.name;
        if (homeErrors.resume) columnErrors.push({ sourceId, sourceName, column: "resume", message: homeErrors.resume });
        if (homeErrors.nextUp) columnErrors.push({ sourceId, sourceName, column: "nextUp", message: homeErrors.nextUp });
        if (homeErrors.latest) columnErrors.push({ sourceId, sourceName, column: "latest", message: homeErrors.latest });
        for (const [viewId, message] of Object.entries(homeErrors.shelves ?? {})) {
          columnErrors.push({ sourceId, sourceName, column: `shelf:${viewId}`, message });
        }
      }
      homeColumnErrors.set(columnErrors);
      const firstSnap: HomeSnapshot = {
        views,
        resume: videoMediaItems(rawHome.resume),
        nextUp: videoMediaItems(rawHome.nextUp),
        latest: videoMediaItems(rawHome.latest),
        shelves: videoHomeShelves(rawHome.shelves),
      };
      applyHomeSnapshot(firstSnap);
      homeCache.set(cacheKey, firstSnap, homeSnapshotCacheTtl(hasRemaining));
      record("library.refresh", sid, { ms: Date.now() - begin });
      if (!hasRemaining) {
        writeSnapshot(cacheKey, firstSnap);
      }

      if (hasRemaining && catalog.shelf) {
        const fetchShelf = catalog.shelf;
        const baseShelves = [...firstSnap.shelves];
        const finalExtra = await loadShelvesInBatches(
          remainingViews,
          hiddenIds,
          (view) => fetchShelf(view).then(videoMediaItems),
          {
            initialSize: 4,
            batchSize: 4,
            isCurrent: current,
            onBatch: (extraShelves) => {
              const merged = [...baseShelves, ...extraShelves];
              homeShelves.set(merged);
              const partialSnap: HomeSnapshot = { ...firstSnap, shelves: merged };
              homeCache.set(cacheKey, partialSnap, homeSnapshotCacheTtl(true));
            },
            onError: (view, error) => {
              if (!current()) return;
              const column = `shelf:${view.Id}`;
              const message = error instanceof Error ? error.message : String(error);
              homeColumnErrors.set([
                ...homeColumnErrors().filter(
                  (entry) => !(entry.sourceId === srv.id && entry.column === column),
                ),
                { sourceId: srv.id, sourceName: srv.name, column, message },
              ]);
            },
          },
        );
        if (!current()) return;
        const fullSnap: HomeSnapshot = { ...firstSnap, shelves: [...baseShelves, ...finalExtra] };
        homeCache.set(cacheKey, fullSnap, homeSnapshotCacheTtl(false));
        writeSnapshot(cacheKey, fullSnap);
      }
    });
  } catch (err) {
    if (!current()) return;
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : t("library.loadHomeFailed"));
    }
  }
}

export async function retryFailedHomeServers(): Promise<void> {
  if (!isMultiServerAllBrowse()) return;
  const failedIds = Array.from(
    new Set([
      ...homeServerStatuses()
        .filter((st) => st.status === "failed" || st.status === "timeout")
        .map((st) => st.sourceId),
      ...homeColumnErrors().map((entry) => entry.sourceId),
    ]),
  );
  if (failedIds.length === 0) return;

  const targets =
    aggregatedHomeTargets.length > 0 ? aggregatedHomeTargets : getAuthenticatedTargets();
  const activeId = activeServer()?.id ?? null;
  const scopeGen = browseScopeGeneration();
  const request = ++homeRequest;
  const current = () =>
    request === homeRequest &&
    scopeGen === browseScopeGeneration() &&
    multiServerBrowseEnabled() &&
    effectiveBrowseScope().mode === "all";

  aggregatedHomeAttemptId += 1;
  const nextStatuses: Record<string, ServerFetchStatus> = { ...aggregatedHomeStatuses };
  for (const id of failedIds) {
    const existing = nextStatuses[id];
    if (existing) {
      nextStatuses[id] = {
        ...existing,
        status: "loading",
        attemptId: aggregatedHomeAttemptId,
        error: undefined,
      };
    }
  }
  homeServerStatuses.set(
    targets
      .map((t) => nextStatuses[t.sourceId])
      .filter((st): st is ServerFetchStatus => Boolean(st)),
  );

  const finalSnap = await runPerServerBudgeted(
    targets,
    (target) => fetchServerHomeBatch(target),
    {
      timeoutMs: DEFAULT_PER_SERVER_TIMEOUT_MS,
      attemptId: aggregatedHomeAttemptId,
      isCurrent: current,
      previousResults: aggregatedHomeResults,
      previousStatuses: aggregatedHomeStatuses,
      onlySourceIds: failedIds,
      onServerSettled: (target, status, snap) => {
        if (!current() || status.attemptId !== aggregatedHomeAttemptId) return;
        aggregatedHomeResults = snap.results;
        aggregatedHomeStatuses = snap.statuses;
        applyAggregatedHomeSnapshot(targets, snap.results, snap.statuses, activeId);
        if (status.status === "ready") refreshCatalogSamples([target], current);
      },
    },
  );
  if (!current()) return;
  aggregatedHomeResults = finalSnap.results;
  aggregatedHomeStatuses = finalSnap.statuses;
  applyAggregatedHomeSnapshot(targets, finalSnap.results, finalSnap.statuses, activeId);
}

export async function retryFailedLibraryServers(): Promise<void> {
  if (!isMultiServerAllBrowse() || !libraryPaginator) return;
  const scopeGen = browseScopeGeneration();
  const request = ++requests.library;
  const current = () =>
    request === requests.library &&
    scopeGen === browseScopeGeneration() &&
    multiServerBrowseEnabled() &&
    effectiveBrowseScope().mode === "all";

  const activeId = activeServer()?.id ?? null;
  pages.library.set({ cursor: pages.library().cursor, status: "loading" });

  const res = await retryFailedServers(
    libraryPaginator,
    libraryPaginatorTargets,
    (target, cur) => fetchServerLibraryPage(target, cur),
    60,
    {
      timeoutMs: DEFAULT_PER_SERVER_TIMEOUT_MS,
      activeServerId: activeId,
      isCurrent: current,
    },
  );
  if (!current()) return;
  commitAcceptedRawEntries(res.rawEntries, libraryPaginator);
  aggregatedLibraryCards.set(
    applyAggregatedLibraryPage(aggregatedLibraryCards(), res, true),
  );
  libraryServerStatuses.set(res.statuses);
  pages.library.set({ cursor: res.hasMore ? "more" : null, status: "idle" });
}

export function loadLibraryFeed(parentId?: string, force = false): Promise<void> {
  const videoViews = activeVideoLibraryViews();
  const requested = parentId && videoViews.some((view) => view.Id === parentId) ? parentId : undefined;
  const currentSelected = selectedLibraryId();
  const selected =
    currentSelected && videoViews.some((view) => view.Id === currentSelected)
      ? currentSelected
      : undefined;
  const parent = requested ?? selected ?? videoViews[0]?.Id ?? "";
  if (parent !== currentSelected) selectedLibraryId.set(parent);
  return loadPage("library", force);
}

export function loadFavoritesFeed(force = false): Promise<void> {
  return loadPage("favorites", force);
}

export async function loadMore(feed: Feed): Promise<void> {
  const page = pages[feed]();
  if (page.status === "loading" || (!page.cursor && page.status !== "failed")) return;
  await loadPage(feed, true, page.cursor);
}

async function loadPage(feed: Feed, force: boolean, cursor: string | null = null): Promise<void> {
  const library = feed === "library";
  if (library && isMultiServerAllBrowse()) {
    const scopeGen = browseScopeGeneration();
    const request = ++requests.library;
    const current = () =>
      request === requests.library &&
      scopeGen === browseScopeGeneration() &&
      multiServerBrowseEnabled() &&
      effectiveBrowseScope().mode === "all";

    showLibrarySkeleton.set(false);
    const targets = getAuthenticatedTargets();
    const sortBy = librarySortBy();
    const activeId = activeServer()?.id ?? null;

    if (!cursor || !libraryPaginator || libraryPaginator.sortBy !== sortBy) {
      libraryPaginatorTargets = targets;
      libraryPaginator = createPaginatorState(targets, sortBy);
      aggregatedLibraryRawItems = new Map();
      aggregatedLibraryCards.set([]);
      libraryTotalCount.set(undefined);
      libraryServerStatuses.set(Object.values(libraryPaginator.serverStatuses));
    }

    pages.library.set({ cursor, status: "loading" });
    const sid = nextSession();
    const begin = Date.now();
    try {
      await withDelayedSkeleton(
        showLibrarySkeleton,
        (aggregatedLibraryCards()?.length ?? 0) === 0,
        current,
        async () => {
          const res = await fetchNextAggregatedPage(
            libraryPaginator!,
            libraryPaginatorTargets,
            (target, cur) => fetchServerLibraryPage(target, cur),
            60,
            {
              timeoutMs: DEFAULT_PER_SERVER_TIMEOUT_MS,
              activeServerId: activeId,
              isCurrent: current,
            },
          );
          if (!current()) return;
          commitAcceptedRawEntries(res.rawEntries, libraryPaginator!);
          aggregatedLibraryCards.set(
            applyAggregatedLibraryPage(aggregatedLibraryCards(), res, Boolean(cursor)),
          );
          libraryServerStatuses.set(res.statuses);
          pages.library.set({ cursor: res.hasMore ? "more" : null, status: "idle" });
          record("library.refresh", sid, { ms: Date.now() - begin, count: res.items.length });
        },
      );
    } catch {
      if (!current()) return;
      pages.library.set({ cursor, status: "failed" });
      record("library.failed", sid, { ms: Date.now() - begin });
    }
    return;
  }

  if (library) {
    aggregatedLibraryCards.set(null);
    aggregatedLibraryRawItems = new Map();
    libraryServerStatuses.set([]);
    libraryPaginator = null;
  }

  const srv = activeServer();
  const request = ++requests[feed];
  const current = () => request === requests[feed] && activeServer() === srv;
  const state = pages[feed];
  const items = library ? libraryItems : favoriteItems;
  const cache = library ? libraryCache : favoritesCache;
  if (library) showLibrarySkeleton.set(false);
  const catalog = activeCatalog();
  if (!srv || !catalog) {
    state.set({ cursor, status: "failed" });
    return;
  }

  const sid = nextSession();
  const begin = Date.now();
  const parentId = selectedLibraryId() || undefined;
  const sortBy = librarySortBy();
  const unwatchedOnly = libraryUnwatchedOnly();
  const key = library
    ? snapshotKey(srv, feed, "pages", parentId ?? "", sortBy, String(unwatchedOnly))
    : snapshotKey(srv, feed, "pages");

  if (!cursor) {
    const mem = cache.get(key);
    const cached = mem?.data ?? readSnapshot<LibrarySnapshot>(key);
    if (cached) {
      record(mem ? "cache.memory" : "cache.disk", sid);
      if (!mem) cache.set(key, cached, 0);
    }
    items.set(cached?.items ?? []);
    if (library) libraryTotalCount.set(cached?.totalCount);
    if (mem && !force && !cache.isStale(key)) {
      state.set({ cursor: mem.data.nextCursor, status: "idle" });
      return;
    }
  }

  state.set({ cursor, status: "loading" });
  try {
    await withDelayedSkeleton(showLibrarySkeleton, library && !items().length, current, async () => {
      const page = await catalog.list({
        ...(library ? { parentId, sortBy, unwatchedOnly } : { favoritesOnly: true }),
        cursor: cursor ?? undefined,
      });
      if (!current()) return;
      const pageItems = library ? videoMediaItems(page.items) : page.items;
      const merged = new Map((cursor ? items() : []).map(item => [item.Id, item]));
      for (const item of pageItems) merged.set(item.Id, item);
      const snapshot = { ...page, items: [...merged.values()] };
      items.set(snapshot.items);
      if (library) libraryTotalCount.set(page.totalCount);
      cache.set(key, snapshot);
      state.set({ cursor: page.nextCursor, status: "idle" });
      record("library.refresh", sid, { ms: Date.now() - begin, count: pageItems.length });
      if (!cursor) writeSnapshot(key, snapshot);
    });
  } catch {
    if (!current()) return;
    state.set({ cursor, status: "failed" });
    record("library.failed", sid, { ms: Date.now() - begin });
  }
}

function findItemInLoadedLists(itemId: string, identity?: SourceIdentity): EmbyMediaItem | null {
  if (identity) {
    const key = sourceItemKey({ ...identity, itemId });
    const aggregated = aggregatedHomeRawItems.get(key) ?? aggregatedLibraryRawItems.get(key);
    if (aggregated) return aggregated;
    if (!isSameServerAccount(activeServer(), identity)) return null;
  }
  const pools = [
    ...resumeItems(),
    ...nextUpItems(),
    ...latestItems(),
    ...libraryItems(),
    ...favoriteItems(),
    ...detailSimilar(),
    ...homeShelves().flatMap((s) => s.items),
  ];
  return pools.find((i) => i.Id === itemId) ?? null;
}

let detailEpisodesRequest = 0;
let detailSimilarRequest = 0;

function patchDetailCache(
  identity: SourceIdentity,
  itemId: string,
  patch: Partial<DetailSnapshot>,
): void {
  const key = sourceItemKey({ ...identity, itemId });
  const existing = detailCache.get(key);
  if (existing) {
    detailCache.set(key, { ...existing.data, ...patch });
  }
}

function isDetailSnapshotComplete(snapshot: DetailSnapshot): boolean {
  return snapshot.episodesLoaded !== false && snapshot.similarLoaded !== false;
}

async function fetchDetailEpisodes(
  detailEpoch: number,
  identity: SourceIdentity,
  accountGeneration: number,
  catalog: MediaCatalog,
  item: EmbyMediaItem,
): Promise<void> {
  const episodeRequest = ++detailEpisodesRequest;
  const current = () =>
    detailEpoch === detailRequest &&
    episodeRequest === detailEpisodesRequest &&
    isSourceSessionAlive(identity, accountGeneration) &&
    detailSource()?.sourceId === identity.sourceId &&
    detailSource()?.userId === identity.userId &&
    detailItem()?.Id === item.Id;
  if (item.Type !== "Series") {
    if (!current()) return;
    detailEpisodes.set([]);
    detailEpisodesError.set(null);
    detailEpisodesLoading.set(false);
    patchDetailCache(identity, item.Id, { episodes: [], episodesLoaded: true });
    return;
  }
  detailEpisodesLoading.set(true);
  detailEpisodesError.set(null);
  try {
    const episodes = await catalog.episodes(item);
    if (!current()) return;
    detailEpisodes.set(episodes);
    patchDetailCache(identity, item.Id, { episodes, episodesLoaded: true });
  } catch (err) {
    if (!current()) return;
    detailEpisodesError.set(
      err instanceof Error ? err.message : t("library.loadDetailFailed"),
    );
  } finally {
    if (current()) detailEpisodesLoading.set(false);
  }
}

async function fetchDetailSimilar(
  detailEpoch: number,
  identity: SourceIdentity,
  accountGeneration: number,
  catalog: MediaCatalog,
  item: EmbyMediaItem,
): Promise<void> {
  const similarRequest = ++detailSimilarRequest;
  const current = () =>
    detailEpoch === detailRequest &&
    similarRequest === detailSimilarRequest &&
    isSourceSessionAlive(identity, accountGeneration) &&
    detailSource()?.sourceId === identity.sourceId &&
    detailSource()?.userId === identity.userId &&
    detailItem()?.Id === item.Id;
  detailSimilarLoading.set(true);
  detailSimilarError.set(null);
  try {
    const similar = await catalog.similar(item.Id);
    if (!current()) return;
    detailSimilar.set(similar);
    patchDetailCache(identity, item.Id, { similar, similarLoaded: true });
  } catch (err) {
    if (!current()) return;
    detailSimilarError.set(
      err instanceof Error ? err.message : t("library.loadDetailFailed"),
    );
  } finally {
    if (current()) detailSimilarLoading.set(false);
  }
}

export async function retryDetailEpisodes(): Promise<void> {
  const item = detailItem();
  const identity = detailSource();
  if (!item || !identity) return;
  const resolved = resolveSourceSession(identity);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog) return;
  await fetchDetailEpisodes(
    detailRequest,
    resolved.identity,
    resolved.accountGeneration,
    catalog,
    item,
  );
}

export async function retryDetailSimilar(): Promise<void> {
  const item = detailItem();
  const identity = detailSource();
  if (!item || !identity) return;
  const resolved = resolveSourceSession(identity);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog) return;
  await fetchDetailSimilar(
    detailRequest,
    resolved.identity,
    resolved.accountGeneration,
    catalog,
    item,
  );
}

export async function loadMediaDetail(
  itemId: string,
  force = false,
  targetSource?: SourceIdentity,
): Promise<void> {
  const request = ++detailRequest;
  detailEpisodesRequest++;
  detailSimilarRequest++;
  showDetailSkeleton.set(false);
  resetDetailTrackers();
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  detailActions.set({ favorite: !!catalog?.setFavorite, played: !!catalog?.setPlayed });
  if (!resolved || !catalog) {
    detailSource.set(null);
    detailItem.set(null);
    detailFocusEpisodeId.set(null);
    detailEpisodes.set([]);
    detailEpisodesLoading.set(false);
    detailEpisodesError.set(null);
    detailSimilar.set([]);
    detailSimilarLoading.set(false);
    detailSimilarError.set(null);
    return;
  }

  const { identity, accountGeneration } = resolved;
  const trackerSource = { sourceId: identity.sourceId, userId: identity.userId };
  const current = () =>
    request === detailRequest && isSourceSessionAlive(identity, accountGeneration);
  detailSource.set(identity);
  detailEpisodesError.set(null);
  detailSimilarError.set(null);
  detailEpisodesLoading.set(false);
  detailSimilarLoading.set(false);
  detailPeerEntries.set([]);
  detailPeersLoading.set(false);

  const localPreview = findItemInLoadedLists(itemId, identity);
  const initialTarget = resolveDetailTarget(itemId, localPreview);
  let targetId = initialTarget.targetId;
  let focusEpisodeId = initialTarget.focusEpisodeId;
  const cacheKey = sourceItemKey({ ...identity, itemId: targetId });
  let hasFullCache = false;

  const mem = detailCache.get(cacheKey);
  if (mem) {
    detailItem.set(mem.data.item);
    detailFocusEpisodeId.set(focusEpisodeId);
    void loadDetailTrackerStatuses(mem.data.item, undefined, trackerSource);
    detailEpisodes.set(mem.data.episodes);
    detailSimilar.set(mem.data.similar);
    hasFullCache = isDetailSnapshotComplete(mem.data);
    if (!force && !detailCache.isStale(cacheKey) && hasFullCache) {
      void loadDetailPeerVersions(identity, mem.data.item, current);
      return;
    }
  } else {
    // Instant preview only when not redirecting an Episode to its parent Series
    const preview = focusEpisodeId ? null : localPreview;
    detailItem.set(preview);
    detailFocusEpisodeId.set(focusEpisodeId);
    detailEpisodes.set([]);
    detailSimilar.set([]);
  }

  const sid = nextSession();
  const started = Date.now();
  record("library.detail_start", sid);
  let loaded = false;
  try {
    await withDelayedSkeleton(showDetailSkeleton, !hasFullCache && !detailItem(), current, async () => {
      let item = await catalog.detail(targetId);
      if (!current()) return;
      if (item.Id !== targetId) throw new Error(t("library.detailMismatch"));

      const redirected = resolveDetailTarget(item.Id, item);
      if (redirected.focusEpisodeId && redirected.targetId !== item.Id) {
        focusEpisodeId = redirected.focusEpisodeId;
        targetId = redirected.targetId;
        const seriesItem = await catalog.detail(targetId);
        if (!current()) return;
        if (seriesItem.Id !== targetId) throw new Error(t("library.detailMismatch"));
        item = seriesItem;
      }

      const finalCacheKey = sourceItemKey({ ...identity, itemId: item.Id });
      const previous = detailCache.get(finalCacheKey);
      const sameItem = previous?.data.item.Id === item.Id;
      const preservedEpisodes = sameItem ? previous.data.episodes : [];
      const preservedSimilar = sameItem ? previous.data.similar : [];
      batch(() => {
        detailSource.set(identity);
        detailItem.set(item);
        detailFocusEpisodeId.set(focusEpisodeId);
        detailEpisodes.set(preservedEpisodes);
        detailSimilar.set(preservedSimilar);
        detailEpisodesError.set(null);
        detailSimilarError.set(null);
      });
      detailCache.set(finalCacheKey, {
        item,
        episodes: preservedEpisodes,
        similar: preservedSimilar,
        episodesLoaded: false,
        similarLoaded: false,
      });
      loaded = true;
      void loadDetailTrackerStatuses(item, undefined, trackerSource);
      void loadDetailPeerVersions(identity, item, current);
      await Promise.allSettled([
        fetchDetailEpisodes(request, identity, accountGeneration, catalog, item),
        fetchDetailSimilar(request, identity, accountGeneration, catalog, item),
      ]);
    });
  } catch (err) {
    if (!current()) return;
    detailEpisodesLoading.set(false);
    detailSimilarLoading.set(false);
    if (!hasFullCache) {
      toast(err instanceof Error ? err.message : t("library.loadDetailFailed"));
    }
  } finally {
    record(!current() ? "library.detail_stale" : loaded ? "library.detail_ready" : "library.detail_failed",
      sid, { ms: Date.now() - started });
  }
}

async function loadDetailPeerVersions(
  primaryIdentity: SourceIdentity,
  primaryItem: EmbyMediaItem,
  isCurrent: () => boolean,
): Promise<void> {
  const isSameAccount = (a: Pick<SourceIdentity, "sourceId" | "userId">, b: Pick<SourceIdentity, "sourceId" | "userId">) =>
    a.sourceId === b.sourceId && a.userId === b.userId;

  const primaryKind =
    primaryItem.Type === "Movie"
      ? ("movie" as const)
      : primaryItem.Type === "Series"
        ? ("series" as const)
        : null;

  const knownPeers: MergedWorkSource[] = [];
  const knownPeerAccounts = new Set<string>();
  for (const src of detailMergedSources()) {
    if (isSameAccount(src, primaryIdentity)) continue;
    const accKey = `${src.sourceId}:${src.userId}`;
    if (knownPeerAccounts.has(accKey)) continue;
    knownPeerAccounts.add(accKey);
    knownPeers.push(src);
  }

  const missingTargets =
    multiServerBrowseEnabled() && primaryKind !== null
      ? getAuthenticatedTargets().filter(
          (t) => !isSameAccount(t, primaryIdentity) && !knownPeerAccounts.has(`${t.sourceId}:${t.userId}`),
        )
      : [];

  if (knownPeers.length === 0 && missingTargets.length === 0) {
    return;
  }

  detailPeersLoading.set(true);

  const upsertPeerEntry = (entry: DetailPeerEntry) => {
    if (!isCurrent()) return;
    const entryKey = sourceItemKey({ ...entry.source, itemId: entry.item.Id });
    const prev = detailPeerEntries();
    const idx = prev.findIndex(
      (p) => sourceItemKey({ ...p.source, itemId: p.item.Id }) === entryKey,
    );
    if (idx >= 0) {
      const next = [...prev];
      next[idx] = entry;
      detailPeerEntries.set(next);
    } else {
      detailPeerEntries.set([...prev, entry]);
    }
  };

  const upsertMergedSource = (src: MergedWorkSource) => {
    if (!isCurrent()) return;
    const prev = detailMergedSources();
    const hasPrimary = prev.some((s) => isSameAccount(s, primaryIdentity));
    const hasSrc = prev.some((s) => isSameAccount(s, src) && s.itemId === src.itemId);
    if (hasPrimary && hasSrc) return;
    const next = [...prev];
    if (!hasPrimary) {
      next.unshift({
        sourceId: primaryIdentity.sourceId,
        sourceName: primaryIdentity.sourceName,
        serverKind: primaryIdentity.serverKind,
        userId: primaryIdentity.userId,
        itemId: primaryItem.Id,
      });
    }
    if (!hasSrc) {
      next.push(src);
    }
    detailMergedSources.set(next);
  };

  const fetchPeer = async (peerSrc: MergedWorkSource): Promise<DetailPeerEntry | null> => {
    const resolved = resolveSourceSession({
      sourceId: peerSrc.sourceId,
      userId: peerSrc.userId,
    });
    if (!resolved) return null;
    const peerCatalog = catalogOpener(resolved);
    if (!peerCatalog) return null;

    const initialKey = sourceItemKey({ ...resolved.identity, itemId: peerSrc.itemId });
    const fullCached = detailCache.get(initialKey);
    if (fullCached && !detailCache.isStale(initialKey)) {
      return {
        source: resolved.identity,
        item: fullCached.data.item,
        episodes: fullCached.data.episodes,
      };
    }
    const peerCached = peerDetailCache.get(initialKey);
    if (peerCached && !peerDetailCache.isStale(initialKey)) {
      return {
        source: resolved.identity,
        item: peerCached.data.item,
        episodes: peerCached.data.episodes,
      };
    }

    let peerItem = await peerCatalog.detail(peerSrc.itemId);
    if (!isCurrent()) return null;
    const redirected = resolveDetailTarget(peerItem.Id, peerItem);
    if (redirected.focusEpisodeId && redirected.targetId !== peerItem.Id) {
      peerItem = await peerCatalog.detail(redirected.targetId);
      if (!isCurrent()) return null;
    }
    const peerEpisodes = peerItem.Type === "Series" ? await peerCatalog.episodes(peerItem) : [];
    if (!isCurrent()) return null;

    const finalKey = sourceItemKey({ ...resolved.identity, itemId: peerItem.Id });
    peerDetailCache.set(initialKey, { item: peerItem, episodes: peerEpisodes });
    if (finalKey !== initialKey) {
      peerDetailCache.set(finalKey, { item: peerItem, episodes: peerEpisodes });
    }
    return {
      source: resolved.identity,
      item: peerItem,
      episodes: peerEpisodes,
    };
  };

  const primaryKey =
    primaryKind !== null
      ? computeWorkMergeKey({
          id: primaryItem.Id,
          title: primaryItem.Name,
          kind: primaryKind,
          year: primaryItem.ProductionYear,
          sourceId: primaryIdentity.sourceId,
          userId: primaryIdentity.userId,
          providerIds: primaryItem.ProviderIds,
          image: () => null,
        })
      : "";

  try {
    const knownTasks = knownPeers.map(async (peer) => {
      try {
        const entry = await fetchPeer(peer);
        if (entry) upsertPeerEntry(entry);
      } catch {
        // Peer fetch failures are non-fatal for primary detail view.
      }
    });

    const discoveryTasks =
      primaryKind !== null && primaryItem.Name.trim()
        ? missingTargets.map(async (target) => {
            try {
              const resolved = resolveSourceSession({
                sourceId: target.sourceId,
                userId: target.userId,
              });
              if (!resolved) return;
              const peerCatalog = catalogOpener(resolved);
              if (!peerCatalog) return;
              const results = await peerCatalog.search(primaryItem.Name.trim());
              if (!isCurrent()) return;
              const matched = results.find((card) => {
                if (card.kind !== primaryKind) return false;
                if (hasConflictingProviderIds(primaryItem.ProviderIds, card.providerIds)) {
                  return false;
                }
                const taggedCard: MediaCard = {
                  ...card,
                  sourceId: resolved.identity.sourceId,
                  userId: resolved.identity.userId,
                };
                return computeWorkMergeKey(taggedCard) === primaryKey;
              });
              if (!matched) return;
              const discovered: MergedWorkSource = {
                sourceId: resolved.identity.sourceId,
                sourceName: resolved.identity.sourceName,
                serverKind: resolved.identity.serverKind,
                userId: resolved.identity.userId,
                itemId: matched.id,
              };
              upsertMergedSource(discovered);
              const entry = await fetchPeer(discovered);
              if (entry) upsertPeerEntry(entry);
            } catch {
              // Peer discovery failures are non-fatal.
            }
          })
        : [];

    await Promise.allSettled([...knownTasks, ...discoveryTasks]);
  } finally {
    if (isCurrent()) {
      detailPeersLoading.set(false);
    }
  }
}

export const searchState = signal<"idle" | "loading" | "empty" | "failed" | "ready">("idle");
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSkeletonTimer: ReturnType<typeof setTimeout> | undefined;

let cancelledThrough = 0;

export function cancelGlobalSearch(): void {
  cancelledThrough = searchRequest;
  clearSearch();
}

function clearSearch(): void {
  searchRequest++;
  clearTimeout(searchTimer);
  clearTimeout(searchSkeletonTimer);
  batch(() => {
    showSearchSkeleton.set(false);
    searchResults.set(null);
    searchState.set("idle");
  });
}

export function setSearchScope(scope: "all" | "current"): void {
  if (searchScope() === scope) return;
  searchScope.set(scope);
  const q = searchResults()?.query?.trim();
  if (q) runGlobalSearch(q);
}

export function setDetailMergedSources(list: MergedWorkSource[]): void {
  detailMergedSources.set(list);
}

export async function openMergedSourceInDetail(source: MergedWorkSource): Promise<boolean> {
  const identity: SourceIdentity = {
    sourceId: source.sourceId,
    sourceName: source.sourceName,
    serverKind: source.serverKind,
    userId: source.userId,
  };
  const resolved = resolveSourceSession(identity);
  if (!resolved) return false;
  await loadMediaDetail(source.itemId, false, resolved.identity);
  return true;
}

export function runGlobalSearch(query: string): void {
  const srv = activeServer();
  if (!query.trim() || !srv) {
    clearSearch();
    return;
  }
  searchRequest++;
  clearTimeout(searchTimer);
  clearTimeout(searchSkeletonTimer);
  showSearchSkeleton.set(false);
  const request = searchRequest;
  const activeId = srv.id;
  const current = () => request === searchRequest && activeServer()?.id === activeId;
  searchState.set("loading");
  searchSkeletonTimer = setTimeout(() => {
    if (current() && searchState() === "loading") {
      showSearchSkeleton.set(true);
    }
  }, 300);
  searchTimer = setTimeout(async () => {
    if (!current()) return;
    const sid = nextSession();
    const started = Date.now();
    record("library.search_start", sid);
    let count: number | undefined;
    try {
      const trimmed = query.trim();
      const allServers = savedServers().filter((s) => Boolean(serverToken(s)));
      if (searchScope() === "all" && allServers.length > 1) {
        const targets: ServerSearchTarget[] = allServers.map((s) => ({
          sourceId: s.id,
          sourceName: s.name,
          serverKind: resolveServerKind(s),
          userId: s.userId,
        }));
        const res = await runAggregatedSearch(
          targets,
          trimmed,
          async (target, q) => {
            const targetSrv = allServers.find(
              (s) => s.id === target.sourceId && s.userId === target.userId,
            );
            if (!targetSrv) return [];
            const token = serverToken(targetSrv);
            if (!token) return [];
            const adapter = sourceAdapters[target.serverKind];
            const catalog = adapter.openCatalog(
              {
                url: resolveActiveRouteUrl(targetSrv),
                userId: targetSrv.userId,
                token,
                deviceId: deviceIdSignal(),
                deviceName: deviceNameSignal(),
              },
              {
                sourceId: target.sourceId,
                sourceName: target.sourceName,
                serverKind: target.serverKind,
                userId: target.userId,
              },
            );
            return catalog.search(q);
          },
          {
            activeServerId: activeId,
            onIncremental: (merged) => {
              if (!current()) return;
              if (merged.length > 0) {
                searchResults.set({ query, items: merged });
                searchState.set("ready");
                clearTimeout(searchSkeletonTimer);
                showSearchSkeleton.set(false);
              }
            },
          },
        );
        if (!current()) return;
        count = res.items.length;
        if (res.succeededCount === 0 && res.failedCount > 0) {
          searchState.set("failed");
          return;
        }
        searchResults.set({ query, items: res.items });
        searchState.set(res.items.length ? "ready" : "empty");
      } else {
        const catalog = activeCatalog();
        if (!catalog) {
          searchState.set("failed");
          return;
        }
        const items = await catalog.search(trimmed);
        if (!current()) return;
        count = items.length;
        searchResults.set({ query, items });
        searchState.set(items.length ? "ready" : "empty");
      }
    } catch {
      if (current()) searchState.set("failed");
    } finally {
      if (current()) {
        clearTimeout(searchSkeletonTimer);
        showSearchSkeleton.set(false);
      }
      const result = request <= cancelledThrough ? "library.search_cancelled"
        : !current() ? "library.search_stale"
        : count === undefined ? "library.search_failed" : "library.search_ready";
      record(result, sid, { ms: Date.now() - started, count });
    }
  }, 180);
}

type MediaField = "favorite" | "played" | "resume";
interface FieldWriteOwner {
  key: string;
  token: number;
}
interface IndexedItem<T> {
  index: number;
  item: T;
}
interface AggregatedResumeRemoval {
  batch: ServerHomeBatch;
  index: number;
  card: MediaCard;
}
interface FieldMembershipCapture {
  singleResume: Array<IndexedItem<EmbyMediaItem>>;
  singleLibrary: Array<IndexedItem<EmbyMediaItem>>;
  singleFavorites: Array<IndexedItem<EmbyMediaItem>>;
  aggregatedResume: AggregatedResumeRemoval[];
  aggregatedLibrary: Array<IndexedItem<MediaCard>>;
}

let fieldWriteSequence = 0;
const fieldWriteOwners = new Map<string, number>();

function beginFieldWrite(
  identity: SourceIdentity,
  itemId: string,
  field: MediaField,
): FieldWriteOwner {
  const key = `${identity.sourceId}\u0000${identity.userId}\u0000${itemId}\u0000${field}`;
  const token = ++fieldWriteSequence;
  fieldWriteOwners.set(key, token);
  return { key, token };
}

function ownsFieldWrite(owner: FieldWriteOwner): boolean {
  return fieldWriteOwners.get(owner.key) === owner.token;
}

function cardMatchesSourceItem(
  card: MediaCard,
  identity: SourceIdentity,
  itemId: string,
): boolean {
  if (card.sourceRef) {
    return (
      card.sourceRef.sourceId === identity.sourceId &&
      card.sourceRef.userId === identity.userId &&
      card.sourceRef.itemId === itemId
    );
  }
  return (
    card.id === itemId &&
    card.sourceId === identity.sourceId &&
    (!card.userId || card.userId === identity.userId)
  );
}

function patchEmbyField(
  item: EmbyMediaItem,
  itemId: string,
  field: "favorite" | "played",
  value: boolean,
): EmbyMediaItem {
  if (item.Id !== itemId) return item;
  if (field === "favorite") {
    return { ...item, UserData: { ...item.UserData, IsFavorite: value } };
  }
  return { ...item, UserData: { ...item.UserData, Played: value } };
}

function patchCardField(card: MediaCard, field: "favorite" | "played", value: boolean): MediaCard {
  return field === "favorite"
    ? { ...card, isFavorite: value }
    : { ...card, isPlayed: value };
}

function readCardField(card: MediaCard, field: "favorite" | "played"): boolean | undefined {
  return field === "favorite" ? card.isFavorite : card.isPlayed;
}

function readEmbyField(item: EmbyMediaItem, field: "favorite" | "played"): boolean | undefined {
  if (field === "favorite") return Boolean(item.UserData?.IsFavorite);
  return Boolean(item.UserData?.Played);
}

function readCurrentFieldValue(
  identity: SourceIdentity,
  itemId: string,
  field: "favorite" | "played",
): boolean | undefined {
  if (
    detailSource()?.sourceId === identity.sourceId &&
    detailSource()?.userId === identity.userId &&
    detailItem()?.Id === itemId
  ) {
    return readEmbyField(detailItem()!, field);
  }
  const search = searchResults();
  const searchCard = search?.items.find((card) => matchesCardSource(card, itemId, identity));
  if (searchCard) return readCardField(searchCard, field);
  if (isSameServerAccount(activeServer(), identity)) {
    const embyItem = [
      ...resumeItems(),
      ...libraryItems(),
      ...latestItems(),
      ...nextUpItems(),
      ...favoriteItems(),
    ].find((item) => item.Id === itemId);
    if (embyItem) return readEmbyField(embyItem, field);
  }
  const batch = aggregatedHomeResults[identity.sourceId];
  if (batch && batch.target.userId === identity.userId) {
    const card = [
      ...batch.resume,
      ...batch.nextUp,
      ...batch.latest,
      ...batch.catalogSample,
    ].find((entry) => cardMatchesSourceItem(entry, identity, itemId));
    if (card) return readCardField(card, field);
  }
  const libraryCard = aggregatedLibraryCards()?.find((card) =>
    cardMatchesSourceItem(card, identity, itemId),
  );
  if (libraryCard) return readCardField(libraryCard, field);
  const raw = aggregatedHomeRawItems.get(sourceItemKey({ ...identity, itemId }));
  if (raw) return readEmbyField(raw, field);
  return undefined;
}

function findLoadedEmbyItem(
  identity: SourceIdentity,
  itemId: string,
): EmbyMediaItem | undefined {
  if (isSameServerAccount(activeServer(), identity)) {
    const single = [
      ...resumeItems(),
      ...libraryItems(),
      ...latestItems(),
      ...nextUpItems(),
      ...favoriteItems(),
    ].find((item) => item.Id === itemId);
    if (single) return single;
  }
  const aggregated = aggregatedHomeRawItems.get(sourceItemKey({ ...identity, itemId }));
  if (aggregated) return aggregated;
  const libraryRaw = aggregatedLibraryRawItems.get(sourceItemKey({ ...identity, itemId }));
  if (libraryRaw) return libraryRaw;
  if (
    detailSource()?.sourceId === identity.sourceId &&
    detailSource()?.userId === identity.userId &&
    detailItem()?.Id === itemId
  ) {
    return detailItem() ?? undefined;
  }
  return undefined;
}

function hasAggregatedSourceItem(identity: SourceIdentity, itemId: string): boolean {
  const key = sourceItemKey({ ...identity, itemId });
  if (aggregatedHomeRawItems.has(key)) return true;
  const batch = aggregatedHomeResults[identity.sourceId];
  if (!batch || batch.target.userId !== identity.userId) return false;
  if (batch.rawItems.has(key)) return true;
  return [...batch.resume, ...batch.nextUp, ...batch.latest, ...batch.catalogSample].some(
    (card) => cardMatchesSourceItem(card, identity, itemId),
  );
}

function applyFieldToViews(
  identity: SourceIdentity,
  itemId: string,
  field: "favorite" | "played",
  value: boolean,
): FieldMembershipCapture {
  const capture: FieldMembershipCapture = {
    singleResume: [],
    singleLibrary: [],
    singleFavorites: [],
    aggregatedResume: [],
    aggregatedLibrary: [],
  };
  const isActive = isSameServerAccount(activeServer(), identity);
  const patchEmbyList = (list: EmbyMediaItem[]) =>
    list.map((item) => patchEmbyField(item, itemId, field, value));

  if (isActive) {
    if (field === "played" && value) {
      const next: EmbyMediaItem[] = [];
      resumeItems().forEach((item, index) => {
        if (item.Id === itemId) capture.singleResume.push({ index, item });
        else next.push(item);
      });
      resumeItems.set(next);
    } else {
      resumeItems.set(patchEmbyList(resumeItems()));
    }
    if (field === "played" && value && libraryUnwatchedOnly()) {
      const next: EmbyMediaItem[] = [];
      libraryItems().forEach((item, index) => {
        if (item.Id === itemId) capture.singleLibrary.push({ index, item });
        else next.push(item);
      });
      libraryItems.set(next);
    } else {
      libraryItems.set(patchEmbyList(libraryItems()));
    }
    latestItems.set(patchEmbyList(latestItems()));
    nextUpItems.set(patchEmbyList(nextUpItems()));
    homeShelves.set(
      homeShelves().map((shelf) => ({ ...shelf, items: patchEmbyList(shelf.items) })),
    );
    if (field === "favorite" && !value) {
      const next: EmbyMediaItem[] = [];
      favoriteItems().forEach((item, index) => {
        if (item.Id === itemId) capture.singleFavorites.push({ index, item });
        else next.push(item);
      });
      favoriteItems.set(next);
    } else {
      favoriteItems.set(patchEmbyList(favoriteItems()));
    }
  }

  const batch = aggregatedHomeResults[identity.sourceId];
  if (batch && batch.target.userId === identity.userId) {
    let batchChanged = false;
    const patchColumn = (cards: MediaCard[], isResumeColumn: boolean): MediaCard[] => {
      let changed = false;
      const next: MediaCard[] = [];
      cards.forEach((card, index) => {
        if (!cardMatchesSourceItem(card, identity, itemId)) {
          next.push(card);
          return;
        }
        changed = true;
        if (field === "played" && value && isResumeColumn) {
          capture.aggregatedResume.push({ batch, index, card });
          return;
        }
        next.push(patchCardField(card, field, value));
      });
      if (changed) batchChanged = true;
      return changed ? next : cards;
    };
    batch.resume = patchColumn(batch.resume, true);
    batch.nextUp = patchColumn(batch.nextUp, false);
    batch.latest = patchColumn(batch.latest, false);
    batch.catalogSample = patchColumn(batch.catalogSample, false);
    const rawKey = sourceItemKey({ ...identity, itemId });
    const raw = batch.rawItems.get(rawKey);
    if (raw) {
      batch.rawItems.set(rawKey, patchEmbyField(raw, itemId, field, value));
      batchChanged = true;
    }
    if (batchChanged && aggregatedHomeCards() !== null) {
      applyAggregatedHomeSnapshot(
        aggregatedHomeTargets,
        aggregatedHomeResults,
        aggregatedHomeStatuses,
        activeServer()?.id ?? null,
      );
    }
  }

  const libraryCards = aggregatedLibraryCards();
  if (libraryCards) {
    const next: MediaCard[] = [];
    libraryCards.forEach((card, index) => {
      if (!cardMatchesSourceItem(card, identity, itemId)) {
        next.push(card);
        return;
      }
      if (field === "played" && value && libraryUnwatchedOnly()) {
        capture.aggregatedLibrary.push({ index, item: card });
      } else {
        next.push(patchCardField(card, field, value));
      }
    });
    aggregatedLibraryCards.set(next);
  }

  const search = searchResults();
  if (search) {
    searchResults.set({
      ...search,
      items: search.items.map((card) =>
        matchesCardSource(card, itemId, identity)
          ? patchCardField(card, field, value)
          : card,
      ),
    });
  }

  if (
    detailSource()?.sourceId === identity.sourceId &&
    detailSource()?.userId === identity.userId &&
    detailItem()?.Id === itemId
  ) {
    detailItem.set(patchEmbyField(detailItem()!, itemId, field, value));
  }
  const cacheKey = sourceItemKey({ ...identity, itemId });
  const existing = detailCache.get(cacheKey);
  if (existing) {
    detailCache.set(cacheKey, {
      ...existing.data,
      item: patchEmbyField(existing.data.item, itemId, field, value),
    });
  }
  return capture;
}

function restoreMembership(
  identity: SourceIdentity,
  itemId: string,
  capture: FieldMembershipCapture,
): void {
  const isActive = isSameServerAccount(activeServer(), identity);
  if (isActive) {
    if (capture.singleResume.length > 0) {
      let list = resumeItems();
      for (const entry of capture.singleResume) {
        if (list.some((item) => item.Id === itemId)) continue;
        const next = [...list];
        next.splice(Math.min(entry.index, next.length), 0, entry.item);
        list = next;
      }
      resumeItems.set(list);
    }
    if (capture.singleLibrary.length > 0) {
      let list = libraryItems();
      for (const entry of capture.singleLibrary) {
        if (list.some((item) => item.Id === itemId)) continue;
        const next = [...list];
        next.splice(Math.min(entry.index, next.length), 0, entry.item);
        list = next;
      }
      libraryItems.set(list);
    }
    if (capture.singleFavorites.length > 0) {
      let list = favoriteItems();
      for (const entry of capture.singleFavorites) {
        if (list.some((item) => item.Id === itemId)) continue;
        const next = [...list];
        next.splice(Math.min(entry.index, next.length), 0, entry.item);
        list = next;
      }
      favoriteItems.set(list);
    }
  }
  if (capture.aggregatedResume.length > 0) {
    for (const entry of capture.aggregatedResume) {
      if (
        entry.batch.resume.some((card) =>
          cardMatchesSourceItem(card, identity, itemId),
        )
      ) {
        continue;
      }
      const next = [...entry.batch.resume];
      next.splice(Math.min(entry.index, next.length), 0, entry.card);
      entry.batch.resume = next;
    }
    if (aggregatedHomeCards() !== null) {
      applyAggregatedHomeSnapshot(
        aggregatedHomeTargets,
        aggregatedHomeResults,
        aggregatedHomeStatuses,
        activeServer()?.id ?? null,
      );
    }
  }
  if (capture.aggregatedLibrary.length > 0 && aggregatedLibraryCards() !== null) {
    let list = aggregatedLibraryCards() ?? [];
    for (const entry of capture.aggregatedLibrary) {
      if (list.some((card) => cardMatchesSourceItem(card, identity, itemId))) continue;
      const next = [...list];
      next.splice(Math.min(entry.index, next.length), 0, entry.item);
      list = next;
    }
    aggregatedLibraryCards.set(list);
  }
}

function removeResumeMembership(
  identity: SourceIdentity,
  itemId: string,
): FieldMembershipCapture {
  const capture: FieldMembershipCapture = {
    singleResume: [],
    singleLibrary: [],
    singleFavorites: [],
    aggregatedResume: [],
    aggregatedLibrary: [],
  };
  if (isSameServerAccount(activeServer(), identity)) {
    const next: EmbyMediaItem[] = [];
    resumeItems().forEach((item, index) => {
      if (item.Id === itemId) capture.singleResume.push({ index, item });
      else next.push(item);
    });
    resumeItems.set(next);
  }
  const batch = aggregatedHomeResults[identity.sourceId];
  if (batch && batch.target.userId === identity.userId) {
    const next: MediaCard[] = [];
    let changed = false;
    batch.resume.forEach((card, index) => {
      if (cardMatchesSourceItem(card, identity, itemId)) {
        capture.aggregatedResume.push({ batch, index, card });
        changed = true;
      } else {
        next.push(card);
      }
    });
    if (changed) {
      batch.resume = next;
      if (aggregatedHomeCards() !== null) {
        applyAggregatedHomeSnapshot(
          aggregatedHomeTargets,
          aggregatedHomeResults,
          aggregatedHomeStatuses,
          activeServer()?.id ?? null,
        );
      }
    }
  }
  return capture;
}

/** Optimistic favorite toggle with per-item serialization and latest-intent coalescing. */
export async function toggleDetailFavorite(): Promise<FavoriteToggleResult> {
  const resolved = resolveTargetSession(detailSource() ?? undefined);
  const catalog = resolved ? catalogOpener(resolved) : null;
  const current = detailItem();
  if (!resolved || !catalog?.setFavorite || !current) return { status: "noop" };

  const { server: srv, identity, accountGeneration } = resolved;
  const itemId = current.Id;
  const queueKey = sourceItemKey({ ...identity, itemId });
  const prevFav = readCurrentFieldValue(identity, itemId, "favorite") ?? Boolean(current.UserData?.IsFavorite);
  const nextFav = !prevFav;
  const write = beginFieldWrite(identity, itemId, "favorite");
  const capture = applyFieldToViews(identity, itemId, "favorite", nextFav);
  const setFavorite = catalog.setFavorite;

  return favoriteQueue.enqueue(queueKey, itemId, prevFav, nextFav, {
    write: (target) => setFavorite(itemId, target),
    isAlive: () => isSourceSessionAlive(identity, accountGeneration),
    onConfirmed: (target, settled) => {
      invalidateLists(srv);
      if (!ownsFieldWrite(write)) return;
      if (settled) {
        applyFieldToViews(identity, itemId, "favorite", target);
        toast(target ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
      }
    },
    onRollback: (confirmed, err) => {
      if (!ownsFieldWrite(write)) return;
      applyFieldToViews(identity, itemId, "favorite", confirmed);
      restoreMembership(identity, itemId, capture);
      toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
    },
  });
}

/** Optimistic played toggle (Vibe Design Tips 017) with field-scoped rollback on error. */
export async function toggleDetailPlayed(): Promise<void> {
  const resolved = resolveTargetSession(detailSource() ?? undefined);
  const catalog = resolved ? catalogOpener(resolved) : null;
  const current = detailItem();
  if (!resolved || !catalog?.setPlayed || !current) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const itemId = current.Id;
  const prevPlayed = readCurrentFieldValue(identity, itemId, "played") ?? Boolean(current.UserData?.Played);
  const nextPlayed = !prevPlayed;
  const write = beginFieldWrite(identity, itemId, "played");
  const capture = applyFieldToViews(identity, itemId, "played", nextPlayed);

  try {
    await catalog.setPlayed(itemId, nextPlayed);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (!ownsFieldWrite(write)) return;
    toast(nextPlayed ? t("library.markedPlayed") : t("library.markedUnplayed"));
    if (nextPlayed) {
      void syncPlaybackProgressToTrackers(current, 1, {
        source: { sourceId: identity.sourceId, userId: identity.userId },
      });
    }
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    applyFieldToViews(identity, itemId, "played", prevPlayed);
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function markResumeItemPlayed(
  itemId: string,
  targetSource?: SourceIdentity,
): Promise<void> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog?.setPlayed) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const isActive = isSameServerAccount(activeServer(), identity);
  const target = isActive ? resumeItems().find((item) => item.Id === itemId) : undefined;
  if (isActive && !target && !hasAggregatedSourceItem(identity, itemId)) return;

  const write = beginFieldWrite(identity, itemId, "played");
  const previous = readCurrentFieldValue(identity, itemId, "played") ?? false;
  const capture = applyFieldToViews(identity, itemId, "played", true);
  const trackerTarget = target ?? findLoadedEmbyItem(identity, itemId);

  try {
    await catalog.setPlayed(itemId, true);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (!ownsFieldWrite(write)) return;
    toast(t("library.markedPlayed"));
    if (trackerTarget) {
      void syncPlaybackProgressToTrackers(trackerTarget, 1, {
        source: { sourceId: identity.sourceId, userId: identity.userId },
      });
    }
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    applyFieldToViews(identity, itemId, "played", previous);
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function removeResumeItem(
  itemId: string,
  targetSource?: SourceIdentity,
): Promise<void> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog?.hideFromResume) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const isActive = isSameServerAccount(activeServer(), identity);
  if (isActive && !resumeItems().some((item) => item.Id === itemId) && !hasAggregatedSourceItem(identity, itemId)) {
    return;
  }

  const write = beginFieldWrite(identity, itemId, "resume");
  const capture = removeResumeMembership(identity, itemId);
  try {
    await catalog.hideFromResume(itemId);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (ownsFieldWrite(write)) toast(t("library.removedFromResume"));
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.removeFromResumeFailed"));
  }
}

export async function toggleCardPlayed(
  itemId: string,
  played: boolean,
  targetSource?: SourceIdentity,
): Promise<void> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog?.setPlayed) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const previous = readCurrentFieldValue(identity, itemId, "played") ?? !played;
  const trackerTarget = played ? findLoadedEmbyItem(identity, itemId) : undefined;
  const write = beginFieldWrite(identity, itemId, "played");
  const capture = applyFieldToViews(identity, itemId, "played", played);

  try {
    await catalog.setPlayed(itemId, played);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (!ownsFieldWrite(write)) return;
    toast(played ? t("library.markedPlayed") : t("library.markedUnplayed"));
    if (played && trackerTarget) {
      void syncPlaybackProgressToTrackers(trackerTarget, 1, {
        source: { sourceId: identity.sourceId, userId: identity.userId },
      });
    }
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    applyFieldToViews(identity, itemId, "played", previous);
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function toggleCardFavorite(
  itemId: string,
  favorite: boolean,
  targetSource?: SourceIdentity,
): Promise<void> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog?.setFavorite) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const previous = readCurrentFieldValue(identity, itemId, "favorite") ?? !favorite;
  const write = beginFieldWrite(identity, itemId, "favorite");
  const capture = applyFieldToViews(identity, itemId, "favorite", favorite);

  try {
    await catalog.setFavorite(itemId, favorite);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (!ownsFieldWrite(write)) return;
    toast(favorite ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    applyFieldToViews(identity, itemId, "favorite", previous);
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
  }
}

export async function resolvePlayableItem(
  itemId: string,
  targetSource?: SourceIdentity,
): Promise<EmbyMediaItem | null> {
  const resolved = resolveTargetSession(targetSource);
  if (!resolved) return null;
  const cached = findItemInLoadedLists(itemId, resolved.identity);
  if (cached) return cached;
  const catalog = catalogOpener(resolved);
  if (!catalog) return null;
  try {
    const item = await catalog.detail(itemId);
    if (!isSourceSessionAlive(resolved.identity, resolved.accountGeneration)) return null;
    return item;
  } catch {
    return null;
  }
}

export interface DirectPlayResolution {
  kind: "play" | "open-detail" | "error";
  item?: EmbyMediaItem;
  itemId: string;
  targetSource?: SourceIdentity;
  message?: string;
}

function isContainerMediaItem(item: Pick<EmbyMediaItem, "Type">): boolean {
  return item.Type === "Series" || item.Type === "BoxSet" || item.Type === "Season";
}

export function resolvePlayableDetailTarget(
  item: EmbyMediaItem | null,
  activeEpisode: EmbyMediaItem | null,
): EmbyMediaItem | null {
  if (activeEpisode) return activeEpisode;
  if (!item || isContainerMediaItem(item)) return null;
  return item;
}

interface SeriesEpisodeRefs {
  ids: Set<string>;
  seasonEpisodes: Set<string>;
}

function collectSeriesEpisodeRefs(
  identity: SourceIdentity,
  series: EmbyMediaItem,
): { resume: SeriesEpisodeRefs; nextUp: SeriesEpisodeRefs } {
  const resume: SeriesEpisodeRefs = { ids: new Set(), seasonEpisodes: new Set() };
  const nextUp: SeriesEpisodeRefs = { ids: new Set(), seasonEpisodes: new Set() };
  const add = (refs: SeriesEpisodeRefs, id: string, season?: number, episode?: number) => {
    refs.ids.add(id);
    if (typeof season === "number" && typeof episode === "number") {
      refs.seasonEpisodes.add(`s${season}e${episode}`);
    }
  };
  const matchesSeries = (item: EmbyMediaItem) =>
    item.Type === "Episode" &&
    (item.SeriesId === series.Id ||
      (Boolean(item.SeriesName) && item.SeriesName === series.Name));
  if (isSameServerAccount(activeServer(), identity)) {
    for (const item of resumeItems()) {
      if (matchesSeries(item)) add(resume, item.Id, item.ParentIndexNumber, item.IndexNumber);
    }
    for (const item of nextUpItems()) {
      if (matchesSeries(item)) add(nextUp, item.Id, item.ParentIndexNumber, item.IndexNumber);
    }
  }
  const aggregated = aggregatedHomeCards();
  if (aggregated) {
    const addCards = (cards: MediaCard[], refs: SeriesEpisodeRefs) => {
      for (const card of cards) {
        if (card.kind !== "episode") continue;
        const sources: MergedWorkSource[] = [];
        if (card.sourceRef) sources.push(card.sourceRef);
        if (card.mergedSources) sources.push(...card.mergedSources);
        for (const src of sources) {
          if (src.sourceId !== identity.sourceId || src.userId !== identity.userId) continue;
          const raw = aggregatedHomeRawItems.get(
            sourceItemKey({ sourceId: identity.sourceId, userId: identity.userId, itemId: src.itemId }),
          );
          const sameSeries =
            (raw && matchesSeries(raw)) ||
            (card.series !== undefined && card.series === series.Name) ||
            card.id === series.Id;
          if (sameSeries) {
            add(refs, src.itemId, card.season ?? raw?.ParentIndexNumber, card.episode ?? raw?.IndexNumber);
          }
        }
      }
    };
    addCards(aggregated.resume, resume);
    addCards(aggregated.nextUp, nextUp);
  }
  return { resume, nextUp };
}

function pickEpisodeFromRefs(
  episodes: EmbyMediaItem[],
  refs: SeriesEpisodeRefs,
): EmbyMediaItem | null {
  return (
    episodes.find((episode) => refs.ids.has(episode.Id)) ??
    episodes.find(
      (episode) =>
        typeof episode.ParentIndexNumber === "number" &&
        typeof episode.IndexNumber === "number" &&
        refs.seasonEpisodes.has(`s${episode.ParentIndexNumber}e${episode.IndexNumber}`),
    ) ??
    null
  );
}

/**
 * Shared direct-play entry: movies/episodes play immediately, series resolve an explicit
 * continue-watching episode or fall back to the detail episode picker; containers are never
 * submitted to the player as a single video.
 */
export async function resolveDirectPlayTarget(
  itemId: string,
  targetSource?: SourceIdentity,
): Promise<DirectPlayResolution> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog) {
    return { kind: "error", itemId, message: t("source.failed") };
  }
  const { identity, accountGeneration } = resolved;
  const cached = findItemInLoadedLists(itemId, identity);
  let item = cached;
  if (!item || isContainerMediaItem(item)) {
    try {
      const fetched = await catalog.detail(itemId);
      if (!isSourceSessionAlive(identity, accountGeneration)) {
        return { kind: "error", itemId, message: t("source.failed") };
      }
      if (fetched.Id !== itemId) {
        return { kind: "error", itemId, message: t("library.detailMismatch") };
      }
      item = fetched;
    } catch (err) {
      return {
        kind: "error",
        itemId,
        message: err instanceof Error ? err.message : t("library.loadDetailFailed"),
      };
    }
  }
  if (!isSourceSessionAlive(identity, accountGeneration)) {
    return { kind: "error", itemId, message: t("source.failed") };
  }
  if (item.Type !== "Series") {
    if (isContainerMediaItem(item)) {
      return { kind: "open-detail", itemId: item.Id, targetSource: identity };
    }
    return { kind: "play", item, itemId: item.Id, targetSource: identity };
  }

  let episodes: EmbyMediaItem[];
  try {
    episodes = await catalog.episodes(item);
  } catch (err) {
    return {
      kind: "error",
      itemId: item.Id,
      targetSource: identity,
      message: err instanceof Error ? err.message : t("player.noEpisodes"),
    };
  }
  if (!isSourceSessionAlive(identity, accountGeneration)) {
    return { kind: "error", itemId: item.Id, message: t("source.failed") };
  }
  if (episodes.length === 0) {
    return {
      kind: "error",
      itemId: item.Id,
      targetSource: identity,
      message: t("player.noEpisodes"),
    };
  }

  const refs = collectSeriesEpisodeRefs(identity, item);
  let explicit = pickEpisodeFromRefs(episodes, refs.resume);
  if (!explicit) {
    const withProgress = episodes
      .filter((episode) => (episode.UserData?.PlaybackPositionTicks ?? 0) > 0)
      .sort((a, b) => {
        const aTime = parseIsoTimestamp(a.UserData?.LastPlayedDate) ?? -Infinity;
        const bTime = parseIsoTimestamp(b.UserData?.LastPlayedDate) ?? -Infinity;
        if (aTime !== bTime) return bTime - aTime;
        return a.Id < b.Id ? -1 : a.Id > b.Id ? 1 : 0;
      });
    explicit = withProgress[0] ?? null;
  }
  if (!explicit) explicit = pickEpisodeFromRefs(episodes, refs.nextUp);
  if (!explicit) {
    return { kind: "open-detail", itemId: item.Id, targetSource: identity };
  }
  return { kind: "play", item: explicit, itemId: explicit.Id, targetSource: identity };
}

export async function toggleResumeItemFavorite(
  itemId: string,
  favorite: boolean,
  targetSource?: SourceIdentity,
): Promise<void> {
  const resolved = resolveTargetSession(targetSource);
  const catalog = resolved ? catalogOpener(resolved) : null;
  if (!resolved || !catalog?.setFavorite) return;

  const { server: srv, identity, accountGeneration } = resolved;
  const isActive = isSameServerAccount(activeServer(), identity);
  if (isActive && !resumeItems().some((item) => item.Id === itemId) && !hasAggregatedSourceItem(identity, itemId)) {
    return;
  }

  const previous = readCurrentFieldValue(identity, itemId, "favorite") ?? !favorite;
  const write = beginFieldWrite(identity, itemId, "favorite");
  const capture = applyFieldToViews(identity, itemId, "favorite", favorite);
  try {
    await catalog.setFavorite(itemId, favorite);
    if (!isSourceSessionAlive(identity, accountGeneration)) return;
    invalidateLists(srv);
    if (!ownsFieldWrite(write)) return;
    toast(favorite ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
  } catch (err) {
    if (!isSourceSessionAlive(identity, accountGeneration) || !ownsFieldWrite(write)) return;
    applyFieldToViews(identity, itemId, "favorite", previous);
    restoreMembership(identity, itemId, capture);
    toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
  }
}
