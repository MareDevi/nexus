import { currentCatalog } from "../../app/catalog";
import type { CatalogPage, MediaCard, MergedWorkSource } from "../../sources/catalog";
import { sources as sourceAdapters } from "../../sources";
import { nextSession, record } from "../../lib/diagnostics";
import { signal } from "nsh";
import { t } from "nsh/i18n";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { snapshotKey, invalidateSnapshots } from "../../lib/emby/snapshots";
import {
  activateSavedServer,
  activeLibraryViews,
  activeServer,
  deviceIdSignal,
  deviceNameSignal,
  savedServers,
  serverToken,
} from "../../lib/emby/store";
import type { EmbyMediaItem, LibrarySortKey } from "../../lib/emby/media";
import { resolveServerKind, type EmbyLibraryView, type EmbyServerConfig } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import {
  runAggregatedSearch,
  type ServerSearchTarget,
} from "../search/aggregate";
import {
  loadDetailTrackerStatuses,
  syncPlaybackProgressToTrackers,
  resetDetailTrackers,
} from "../../lib/trackers/store";
import { LruSwrCache, parseJsonSafe } from "./cache";
import { FavoriteWriteQueue, type FavoriteToggleResult } from "./favoriteQueue";
import { homeSnapshotCacheTtl, loadShelvesInBatches, splitShelfBatches } from "./homeBatch";
import { activeHiddenHomeLibraryIds } from "../../lib/config";

export type { FavoriteToggleResult };

export interface LibraryShelf {
  view: EmbyLibraryView;
  items: EmbyMediaItem[];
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
}

export const resumeItems = signal<EmbyMediaItem[]>([]);
export const nextUpItems = signal<EmbyMediaItem[]>([]);
export const latestItems = signal<EmbyMediaItem[]>([]);
export const homeShelves = signal<LibraryShelf[]>([]);
export const libraryItems = signal<EmbyMediaItem[]>([]);
export const libraryTotalCount = signal<number | undefined>(undefined);
export const selectedLibraryId = signal<string>("");
export const librarySortBy = signal<LibrarySortKey>("DateCreated");
export const libraryUnwatchedOnly = signal<boolean>(false);

export const favoriteItems = signal<EmbyMediaItem[]>([]);
export const detailActions = signal({ favorite: false, played: false });
export const detailItem = signal<EmbyMediaItem | null>(null);
export const detailEpisodes = signal<EmbyMediaItem[]>([]);
export const detailSimilar = signal<EmbyMediaItem[]>([]);
export const detailMergedSources = signal<MergedWorkSource[]>([]);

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

let homeRequest = 0;
const requests = { library: 0, favorites: 0 };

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
  resetPages();
  detailRequest++;
  cancelGlobalSearch();
  resetDetailTrackers();
  detailActions.set({ favorite: false, played: false });
  detailItem.set(null);
  detailEpisodes.set([]);
  detailSimilar.set([]);
  selectedLibraryId.set("");
  libraryTotalCount.set(undefined);
  librarySortBy.set("DateCreated");
  libraryUnwatchedOnly.set(false);
  showHomeSkeleton.set(false);
  showLibrarySkeleton.set(false);
  showDetailSkeleton.set(false);
  homeCache.clear();
  libraryCache.clear();
  favoritesCache.clear();
  detailCache.clear();
  resumeItems.set([]);
  nextUpItems.set([]);
  latestItems.set([]);
  homeShelves.set([]);
  libraryItems.set([]);
  favoriteItems.set([]);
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
  if (snap.views.length > 0) activeLibraryViews.set(snap.views);
  resumeItems.set(snap.resume);
  nextUpItems.set(snap.nextUp);
  latestItems.set(snap.latest);
  homeShelves.set(snap.shelves);
}

function invalidateLists(server: EmbyServerConfig): void {
  invalidateSnapshots(server);
  if (activeServer() !== server) return;
  homeRequest++;
  resetPages();
  showHomeSkeleton.set(false);
  showLibrarySkeleton.set(false);
  homeCache.clear();
  libraryCache.clear();
  favoritesCache.clear();
}

function readSnapshot<T>(key: string): T | null {
  const snapshot = parseJsonSafe<{ key: string; data: T }>(CacheStore.readCache(key));
  return snapshot?.key === key ? snapshot.data : null;
}

function writeSnapshot<T>(key: string, data: T): void {
  CacheStore.writeCache(key, JSON.stringify({ key, data }));
}

export async function loadHomeFeed(force = false): Promise<void> {
  const srv = activeServer();
  const request = ++homeRequest;
  const current = () => request === homeRequest && activeServer() === srv;
  showHomeSkeleton.set(false);
  const catalog = currentCatalog();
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

      const hiddenIds = activeHiddenHomeLibraryIds();
      const batches = splitShelfBatches(views, hiddenIds, 6, 4);
      const firstViews = batches[0] ?? [];
      const remainingViews = batches.slice(1).flat();

      const hasRemaining = remainingViews.length > 0 && Boolean(catalog.shelf);
      const firstSnap = { views, ...await catalog.home(firstViews) };
      if (!current()) return;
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
          (view) => fetchShelf(view),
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

export function loadLibraryFeed(parentId?: string, force = false): Promise<void> {
  const parent = parentId ?? (selectedLibraryId() || activeLibraryViews()[0]?.Id || "");
  if (parent !== selectedLibraryId()) selectedLibraryId.set(parent);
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
  const srv = activeServer();
  const request = ++requests[feed];
  const current = () => request === requests[feed] && activeServer() === srv;
  const state = pages[feed];
  const library = feed === "library";
  const items = library ? libraryItems : favoriteItems;
  const cache = library ? libraryCache : favoritesCache;
  if (library) showLibrarySkeleton.set(false);
  const catalog = currentCatalog();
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
      const merged = new Map((cursor ? items() : []).map(item => [item.Id, item]));
      for (const item of page.items) merged.set(item.Id, item);
      const snapshot = { ...page, items: [...merged.values()] };
      items.set(snapshot.items);
      if (library) libraryTotalCount.set(page.totalCount);
      cache.set(key, snapshot);
      state.set({ cursor: page.nextCursor, status: "idle" });
      record("library.refresh", sid, { ms: Date.now() - begin, count: page.items.length });
      if (!cursor) writeSnapshot(key, snapshot);
    });
  } catch {
    if (!current()) return;
    state.set({ cursor, status: "failed" });
    record("library.failed", sid, { ms: Date.now() - begin });
  }
}

function findItemInLoadedLists(itemId: string): EmbyMediaItem | null {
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

export async function loadMediaDetail(itemId: string, force = false): Promise<void> {
  const srv = activeServer();
  const request = ++detailRequest;
  const current = () => request === detailRequest && activeServer() === srv;
  showDetailSkeleton.set(false);
  resetDetailTrackers();
  const catalog = currentCatalog();
  detailActions.set({ favorite: !!catalog?.setFavorite, played: !!catalog?.setPlayed });
  if (!srv || !catalog) {
    detailItem.set(null);
    detailEpisodes.set([]);
    detailSimilar.set([]);
    return;
  }

  const cacheKey = JSON.stringify([srv.id, srv.userId, itemId]);
  let hasFullCache = false;

  const mem = detailCache.get(cacheKey);
  if (mem) {
    detailItem.set(mem.data.item);
    void loadDetailTrackerStatuses(mem.data.item);
    detailEpisodes.set(mem.data.episodes);
    detailSimilar.set(mem.data.similar);
    hasFullCache = true;
    if (!force && !detailCache.isStale(cacheKey)) {
      return;
    }
  } else {
    // Instant preview from already-loaded Home/Library card while full detail fetches
    const preview = findItemInLoadedLists(itemId);
    detailItem.set(preview);
    detailEpisodes.set([]);
    detailSimilar.set([]);
  }

  const sid = nextSession();
  const started = Date.now();
  record("library.detail_start", sid);
  let loaded = false;
  try {
    await withDelayedSkeleton(showDetailSkeleton, !hasFullCache && !detailItem(), current, async () => {
      const [item, similar] = await Promise.all([
        catalog.detail(itemId),
        catalog.similar(itemId),
      ]);
      if (!current()) return;
      if (item.Id !== itemId) throw new Error(t("library.detailMismatch"));
      const episodes = await catalog.episodes(item);
      if (!current()) return;
      detailItem.set(item);
      detailEpisodes.set(episodes);
      detailSimilar.set(similar);
      detailCache.set(cacheKey, { item, episodes, similar });
      void loadDetailTrackerStatuses(item);
      loaded = true;
    });
  } catch (err) {
    if (!current()) return;
    if (!hasFullCache) {
      toast(err instanceof Error ? err.message : t("library.loadDetailFailed"));
    }
  } finally {
    record(!current() ? "library.detail_stale" : loaded ? "library.detail_ready" : "library.detail_failed",
      sid, { ms: Date.now() - started });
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
  showSearchSkeleton.set(false);
  searchResults.set(null);
  searchState.set("idle");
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
  const preserved = detailMergedSources();
  const active = activeServer();
  if (!active || active.id !== source.sourceId || resolveServerKind(active) !== source.serverKind) {
    try {
      const ok = await activateSavedServer(source.sourceId, source.serverKind);
      if (!ok) return false;
    } catch (err) {
      toast(err instanceof Error ? err.message : t("source.switchFailed"));
      return false;
    }
  }
  detailMergedSources.set(preserved);
  await loadMediaDetail(source.itemId);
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
        const catalog = currentCatalog();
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

/** Optimistic favorite toggle with per-item serialization and latest-intent coalescing. */
export async function toggleDetailFavorite(): Promise<FavoriteToggleResult> {
  const srv = activeServer();
  const catalog = currentCatalog();
  const current = detailItem();
  if (!srv || !catalog?.setFavorite || !current) return { status: "noop" };

  const itemId = current.Id;
  const queueKey = JSON.stringify([srv.id, srv.userId, itemId]);
  const prevFav = Boolean(current.UserData?.IsFavorite);
  const nextFav = !prevFav;

  detailItem.set({
    ...current,
    UserData: { ...current.UserData, IsFavorite: nextFav },
  });

  const setFavorite = catalog.setFavorite;
  return favoriteQueue.enqueue(queueKey, itemId, prevFav, nextFav, {
    write: (target) => setFavorite(itemId, target),
    isAlive: () => activeServer() === srv,
    onConfirmed: (target, settled) => {
      invalidateLists(srv);
      const cacheKey = JSON.stringify([srv.id, srv.userId, itemId]);
      const existing = detailCache.get(cacheKey);
      if (existing) {
        detailCache.set(cacheKey, {
          ...existing.data,
          item: {
            ...existing.data.item,
            UserData: { ...existing.data.item.UserData, IsFavorite: target },
          },
        });
      }
      if (!target) {
        favoriteItems.set(favoriteItems().filter((item) => item.Id !== itemId));
      }
      if (settled && detailItem()?.Id === itemId) {
        toast(target ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
      }
    },
    onRollback: (confirmed, err) => {
      const liveDetail = detailItem();
      if (liveDetail?.Id === itemId) {
        detailItem.set({
          ...liveDetail,
          UserData: { ...liveDetail.UserData, IsFavorite: confirmed },
        });
        toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
      }
    },
  });
}

/** Optimistic played toggle (Vibe Design Tips 017) with rollback on error. */
export async function toggleDetailPlayed(): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  const current = detailItem();
  if (!srv || !catalog?.setPlayed || !current) return;

  const request = detailRequest;
  const prevPlayed = Boolean(current.UserData?.Played);
  const nextPlayed = !prevPlayed;
  const updated = {
    ...current,
    UserData: { ...current.UserData, Played: nextPlayed },
  };
  detailItem.set(updated);

  try {
    await catalog.setPlayed(current.Id, nextPlayed);
    invalidateLists(srv);
    if (request !== detailRequest || activeServer() !== srv) return;
    const cacheKey = JSON.stringify([srv.id, srv.userId, current.Id]);
    const existing = detailCache.get(cacheKey);
    if (existing) {
      detailCache.set(cacheKey, { ...existing.data, item: updated });
    }
    toast(nextPlayed ? t("library.markedPlayed") : t("library.markedUnplayed"));
    if (nextPlayed) {
      void syncPlaybackProgressToTrackers(current, 1);
    }
  } catch (err) {
    if (detailItem() !== updated || activeServer() !== srv) return;
    detailItem.set({
      ...current,
      UserData: { ...current.UserData, Played: prevPlayed },
    });
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function markResumeItemPlayed(itemId: string): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  if (!srv || !catalog?.setPlayed) return;

  const previous = resumeItems();
  const target = previous.find((item) => item.Id === itemId);
  if (!target) return;

  resumeItems.set(previous.filter((item) => item.Id !== itemId));
  try {
    await catalog.setPlayed(itemId, true);
    invalidateLists(srv);
    if (activeServer() !== srv) return;
    toast(t("library.markedPlayed"));
    void syncPlaybackProgressToTrackers(target, 1);
  } catch (err) {
    if (activeServer() !== srv) return;
    resumeItems.set(previous);
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function removeResumeItem(itemId: string): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  if (!srv || !catalog?.hideFromResume) return;

  const previous = resumeItems();
  if (!previous.some((item) => item.Id === itemId)) return;

  resumeItems.set(previous.filter((item) => item.Id !== itemId));
  try {
    await catalog.hideFromResume(itemId);
    invalidateLists(srv);
    if (activeServer() !== srv) return;
    toast(t("library.removedFromResume"));
  } catch (err) {
    if (activeServer() !== srv) return;
    resumeItems.set(previous);
    toast(err instanceof Error ? err.message : t("library.removeFromResumeFailed"));
  }
}

export async function toggleCardPlayed(itemId: string, played: boolean): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  if (!srv || !catalog?.setPlayed) return;

  const prevResume = resumeItems();
  const prevLibrary = libraryItems();
  const prevLatest = latestItems();
  const prevNextUp = nextUpItems();
  const prevShelves = homeShelves();
  const prevFavorites = favoriteItems();
  const prevSearch = searchResults();
  const targetResume = prevResume.find((item) => item.Id === itemId);

  const patchList = (list: EmbyMediaItem[]) =>
    list.map((item) =>
      item.Id === itemId
        ? { ...item, UserData: { ...item.UserData, Played: played } }
        : item,
    );

  if (played && targetResume) {
    resumeItems.set(prevResume.filter((item) => item.Id !== itemId));
  } else {
    resumeItems.set(patchList(prevResume));
  }
  libraryItems.set(patchList(prevLibrary));
  latestItems.set(patchList(prevLatest));
  nextUpItems.set(patchList(prevNextUp));
  homeShelves.set(prevShelves.map((shelf) => ({ ...shelf, items: patchList(shelf.items) })));
  favoriteItems.set(patchList(prevFavorites));
  if (prevSearch) {
    searchResults.set({
      ...prevSearch,
      items: prevSearch.items.map((c) => (c.id === itemId ? { ...c, isPlayed: played } : c)),
    });
  }

  try {
    await catalog.setPlayed(itemId, played);
    invalidateLists(srv);
    if (activeServer() !== srv) return;
    toast(played ? t("library.markedPlayed") : t("library.markedUnplayed"));
    if (played && targetResume) {
      void syncPlaybackProgressToTrackers(targetResume, 1);
    }
  } catch (err) {
    if (activeServer() !== srv) return;
    resumeItems.set(prevResume);
    libraryItems.set(prevLibrary);
    latestItems.set(prevLatest);
    nextUpItems.set(prevNextUp);
    homeShelves.set(prevShelves);
    favoriteItems.set(prevFavorites);
    searchResults.set(prevSearch);
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}

export async function toggleCardFavorite(itemId: string, favorite: boolean): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  if (!srv || !catalog?.setFavorite) return;

  const prevResume = resumeItems();
  const prevLibrary = libraryItems();
  const prevLatest = latestItems();
  const prevNextUp = nextUpItems();
  const prevShelves = homeShelves();
  const prevFavorites = favoriteItems();
  const prevSearch = searchResults();

  const patchList = (list: EmbyMediaItem[]) =>
    list.map((item) =>
      item.Id === itemId
        ? { ...item, UserData: { ...item.UserData, IsFavorite: favorite } }
        : item,
    );

  resumeItems.set(patchList(prevResume));
  libraryItems.set(patchList(prevLibrary));
  latestItems.set(patchList(prevLatest));
  nextUpItems.set(patchList(prevNextUp));
  homeShelves.set(prevShelves.map((shelf) => ({ ...shelf, items: patchList(shelf.items) })));
  if (!favorite) {
    favoriteItems.set(prevFavorites.filter((item) => item.Id !== itemId));
  } else {
    favoriteItems.set(patchList(prevFavorites));
  }
  if (prevSearch) {
    searchResults.set({
      ...prevSearch,
      items: prevSearch.items.map((c) => (c.id === itemId ? { ...c, isFavorite: favorite } : c)),
    });
  }

  try {
    await catalog.setFavorite(itemId, favorite);
    invalidateLists(srv);
    if (activeServer() !== srv) return;
    toast(favorite ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
  } catch (err) {
    if (activeServer() !== srv) return;
    resumeItems.set(prevResume);
    libraryItems.set(prevLibrary);
    latestItems.set(prevLatest);
    nextUpItems.set(prevNextUp);
    homeShelves.set(prevShelves);
    favoriteItems.set(prevFavorites);
    searchResults.set(prevSearch);
    toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
  }
}

export async function resolvePlayableItem(itemId: string): Promise<EmbyMediaItem | null> {
  const cached = findItemInLoadedLists(itemId);
  if (cached) return cached;
  const catalog = currentCatalog();
  if (!catalog) return null;
  try {
    return await catalog.detail(itemId);
  } catch {
    return null;
  }
}

export async function toggleResumeItemFavorite(itemId: string, favorite: boolean): Promise<void> {
  const srv = activeServer();
  const catalog = currentCatalog();
  if (!srv || !catalog?.setFavorite) return;

  const previous = resumeItems();
  if (!previous.some((item) => item.Id === itemId)) return;

  resumeItems.set(
    previous.map((item) =>
      item.Id === itemId
        ? { ...item, UserData: { ...item.UserData, IsFavorite: favorite } }
        : item,
    ),
  );
  try {
    await catalog.setFavorite(itemId, favorite);
    invalidateLists(srv);
    if (activeServer() !== srv) return;
    if (!favorite) {
      favoriteItems.set(favoriteItems().filter((item) => item.Id !== itemId));
    }
    toast(favorite ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
  } catch (err) {
    if (activeServer() !== srv) return;
    resumeItems.set(previous);
    toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
  }
}
