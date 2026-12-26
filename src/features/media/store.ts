import { nextSession, record } from "../../lib/diagnostics";
import { signal } from "nsh";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { snapshotKey, invalidateSnapshots } from "../../lib/emby/snapshots";
import { fetchUserViews } from "../../lib/emby/client";
import {
  activeLibraryViews,
  activeServer,
  serverToken,
  deviceIdSignal,
  deviceNameSignal,
} from "../../lib/emby/store";
import {
  fetchItemDetail,
  fetchLatestItems,
  fetchLibraryItems,
  fetchNextUpItems,
  fetchResumeItems,
  fetchSeriesEpisodes,
  fetchSimilarItems,
  searchEmbyItems,
  setItemFavorite,
  setItemPlayed,
  type EmbyMediaItem,
  type EmbySessionAuth,
  type LibrarySortKey,
} from "../../lib/emby/media";
import type { EmbyLibraryView, EmbyServerConfig } from "../../lib/emby/types";
import {
  loadDetailTrackerStatuses,
  syncPlaybackProgressToTrackers,
  resetDetailTrackers,
} from "../../lib/trackers/store";
import { LruSwrCache, parseJsonSafe } from "./cache";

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

interface LibrarySnapshot {
  items: EmbyMediaItem[];
  totalCount: number;
}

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
export const libraryTotalCount = signal<number>(0);
export const selectedLibraryId = signal<string>("");
export const librarySortBy = signal<LibrarySortKey>("DateCreated");
export const libraryUnwatchedOnly = signal<boolean>(false);

export const favoriteItems = signal<EmbyMediaItem[]>([]);
export const detailItem = signal<EmbyMediaItem | null>(null);
export const detailEpisodes = signal<EmbyMediaItem[]>([]);
export const detailSimilar = signal<EmbyMediaItem[]>([]);

export const showHomeSkeleton = signal<boolean>(false);
export const showLibrarySkeleton = signal<boolean>(false);
export const showDetailSkeleton = signal<boolean>(false);
export const searchResults = signal<{ query: string; items: EmbyMediaItem[] } | null>(null);

// L1 in-memory SWR caches (stale thresholds: 30s home/detail/favorites, 60s library grids)
const homeCache = new LruSwrCache<HomeSnapshot>(4, 30_000);
const libraryCache = new LruSwrCache<LibrarySnapshot>(32, 60_000);
const favoritesCache = new LruSwrCache<EmbyMediaItem[]>(4, 30_000);
const detailCache = new LruSwrCache<DetailSnapshot>(60, 30_000);

let homeRequest = 0;
let libraryRequest = 0;
let favoritesRequest = 0;
let detailRequest = 0;
let searchRequest = 0;

export function resetMediaCaches(): void {
  homeRequest++;
  libraryRequest++;
  favoritesRequest++;
  detailRequest++;
  cancelGlobalSearch();
  resetDetailTrackers();
  detailItem.set(null);
  detailEpisodes.set([]);
  detailSimilar.set([]);
  selectedLibraryId.set("");
  libraryTotalCount.set(0);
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

export function currentSessionAuth(): EmbySessionAuth | null {
  const srv = activeServer();
  if (!srv) return null;
  const token = serverToken(srv);
  if (!token) return null;
  return {
    url: srv.url,
    userId: srv.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  };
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
  libraryRequest++;
  favoritesRequest++;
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
  const session = currentSessionAuth();
  if (!srv || !session) return;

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
        views = await fetchUserViews(
          session.url,
          session.userId,
          session.token,
          session.deviceId,
          session.deviceName,
        );
        if (!current()) return;
        activeLibraryViews.set(views);
      }

      const [resume, nextUp, latest, shelvesRaw] = await Promise.all([
        fetchResumeItems(session, 12),
        fetchNextUpItems(session, 12),
        fetchLatestItems(session, 16),
        Promise.all(
          views.slice(0, 8).map(async (view) => {
            try {
              const items = await fetchLatestItems(session, 16, view.Id);
              return { view, items };
            } catch {
              return { view, items: [] };
            }
          }),
        ),
      ]);

      if (!current()) return;
      const snap: HomeSnapshot = {
        views,
        resume,
        nextUp,
        latest,
        shelves: shelvesRaw.filter((s) => s.items.length > 0),
      };
      applyHomeSnapshot(snap);
      homeCache.set(cacheKey, snap);
      record("library.refresh", sid, { ms: Date.now() - begin });
      writeSnapshot(cacheKey, snap);
    });
  } catch (err) {
    if (!current()) return;
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : "加载首页内容失败");
    }
  }
}

export async function loadLibraryFeed(parentId?: string, force = false): Promise<void> {
  const srv = activeServer();
  const request = ++libraryRequest;
  const current = () => request === libraryRequest && activeServer() === srv;
  showLibrarySkeleton.set(false);
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const views = activeLibraryViews();
  const resolvedParent = parentId ?? (selectedLibraryId() || views[0]?.Id || "");
  if (resolvedParent !== selectedLibraryId()) {
    selectedLibraryId.set(resolvedParent);
  }

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = snapshotKey(srv, "library", resolvedParent, librarySortBy(), String(libraryUnwatchedOnly()));
  let hasCache = false;

  const mem = libraryCache.get(cacheKey);
  if (mem) {
    record("cache.memory", sid);
    libraryItems.set(mem.data.items);
    libraryTotalCount.set(mem.data.totalCount);
    hasCache = true;
    if (!force && !libraryCache.isStale(cacheKey)) {
      return;
    }
  } else {
    const disk = readSnapshot<LibrarySnapshot>(cacheKey);
    if (disk) {
      record("cache.disk", sid);
      libraryItems.set(disk.items);
      libraryTotalCount.set(disk.totalCount);
      libraryCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  if (!hasCache) {
    libraryItems.set([]);
    libraryTotalCount.set(0);
  }
  try {
    await withDelayedSkeleton(showLibrarySkeleton, !hasCache, current, async () => {
      const res = await fetchLibraryItems(session, {
        parentId: resolvedParent || undefined,
        sortBy: librarySortBy(),
        unwatchedOnly: libraryUnwatchedOnly(),
        limit: 60,
      });
      if (!current()) return;
      libraryItems.set(res.items);
      libraryTotalCount.set(res.totalCount);
      libraryCache.set(cacheKey, res);
      record("library.refresh", sid, { ms: Date.now() - begin });
      writeSnapshot(cacheKey, res);
    });
  } catch (err) {
    if (!current()) return;
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : "加载媒体库失败");
    }
  }
}

export async function loadFavoritesFeed(force = false): Promise<void> {
  const srv = activeServer();
  const request = ++favoritesRequest;
  const current = () => request === favoritesRequest && activeServer() === srv;
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = snapshotKey(srv, "favorites");
  let hasCache = false;

  const mem = favoritesCache.get(cacheKey);
  if (mem) {
    record("cache.memory", sid);
    favoriteItems.set(mem.data);
    hasCache = true;
    if (!force && !favoritesCache.isStale(cacheKey)) {
      return;
    }
  } else {
    const disk = readSnapshot<EmbyMediaItem[]>(cacheKey);
    if (disk) {
      record("cache.disk", sid);
      favoriteItems.set(disk);
      favoritesCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  try {
    const res = await fetchLibraryItems(session, { favoritesOnly: true, limit: 60 });
    if (!current()) return;
    favoriteItems.set(res.items);
    favoritesCache.set(cacheKey, res.items);
    record("library.refresh", sid, { ms: Date.now() - begin });
    writeSnapshot(cacheKey, res.items);
  } catch (err) {
    if (!current()) return;
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : "加载收藏失败");
    }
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
  const session = currentSessionAuth();
  if (!srv || !session) {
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
        fetchItemDetail(session, itemId),
        fetchSimilarItems(session, itemId, 14),
      ]);
      if (!current()) return;
      if (item.Id !== itemId) throw new Error("影片详情与请求不符");
      const episodes = item.Type === "Series" ? await fetchSeriesEpisodes(session, item.Id) : [];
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
      toast(err instanceof Error ? err.message : "加载影片详情失败");
    }
  } finally {
    record(!current() ? "library.detail_stale" : loaded ? "library.detail_ready" : "library.detail_failed",
      sid, { ms: Date.now() - started });
  }
}

export const searchState = signal<"idle" | "loading" | "empty" | "failed" | "ready">("idle");
let searchTimer: ReturnType<typeof setTimeout> | undefined;

let cancelledThrough = 0;

export function cancelGlobalSearch(): void {
  cancelledThrough = searchRequest;
  clearSearch();
}

function clearSearch(): void {
  searchRequest++;
  clearTimeout(searchTimer);
  searchResults.set(null);
  searchState.set("idle");
}

export function runGlobalSearch(query: string): void {
  clearSearch();
  const srv = activeServer();
  if (!query.trim() || !srv) return;
  const request = searchRequest;
  const current = () => request === searchRequest && activeServer() === srv;
  searchState.set("loading");
  searchTimer = setTimeout(async () => {
    if (!current()) return;
    const sid = nextSession();
    const started = Date.now();
    record("library.search_start", sid);
    let count: number | undefined;
    try {
      const session = currentSessionAuth();
      if (!session) {
        searchState.set("failed");
        return;
      }
      const items = await searchEmbyItems(session, query.trim(), 16);
      if (!current()) return;
      count = items.length;
      searchResults.set({ query, items });
      searchState.set(items.length ? "ready" : "empty");
    } catch {
      if (current()) searchState.set("failed");
    } finally {
      const result = request <= cancelledThrough ? "library.search_cancelled"
        : !current() ? "library.search_stale"
        : count === undefined ? "library.search_failed" : "library.search_ready";
      record(result, sid, { ms: Date.now() - started, count });
    }
  }, 180);
}

/** Optimistic favorite toggle (Vibe Design Tips 017) with rollback on error. */
export async function toggleDetailFavorite(): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  const current = detailItem();
  if (!srv || !session || !current) return;

  const request = detailRequest;
  const prevFav = Boolean(current.UserData?.IsFavorite);
  const nextFav = !prevFav;
  const updated = {
    ...current,
    UserData: { ...(current.UserData ?? {}), IsFavorite: nextFav },
  };
  detailItem.set(updated);

  try {
    await setItemFavorite(session, current.Id, nextFav);
    invalidateLists(srv);
    if (request !== detailRequest || activeServer() !== srv) return;
    const cacheKey = JSON.stringify([srv.id, srv.userId, current.Id]);
    const existing = detailCache.get(cacheKey);
    if (existing) {
      detailCache.set(cacheKey, { ...existing.data, item: updated });
    }
    if (!nextFav) favoriteItems.set(favoriteItems().filter(item => item.Id !== current.Id));
    toast(nextFav ? "已加入收藏" : "已取消收藏");
  } catch (err) {
    if (detailItem() !== updated || activeServer() !== srv) return;
    detailItem.set({
      ...current,
      UserData: { ...(current.UserData ?? {}), IsFavorite: prevFav },
    });
    toast(err instanceof Error ? err.message : "收藏操作失败，已还原");
  }
}

/** Optimistic played toggle (Vibe Design Tips 017) with rollback on error. */
export async function toggleDetailPlayed(): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  const current = detailItem();
  if (!srv || !session || !current) return;

  const request = detailRequest;
  const prevPlayed = Boolean(current.UserData?.Played);
  const nextPlayed = !prevPlayed;
  const updated = {
    ...current,
    UserData: { ...(current.UserData ?? {}), Played: nextPlayed },
  };
  detailItem.set(updated);

  try {
    await setItemPlayed(session, current.Id, nextPlayed);
    invalidateLists(srv);
    if (request !== detailRequest || activeServer() !== srv) return;
    const cacheKey = JSON.stringify([srv.id, srv.userId, current.Id]);
    const existing = detailCache.get(cacheKey);
    if (existing) {
      detailCache.set(cacheKey, { ...existing.data, item: updated });
    }
    toast(nextPlayed ? "已标记为看过" : "已标记为未看");
    if (nextPlayed) {
      void syncPlaybackProgressToTrackers(current, 1);
    }
  } catch (err) {
    if (detailItem() !== updated || activeServer() !== srv) return;
    detailItem.set({
      ...current,
      UserData: { ...(current.UserData ?? {}), Played: prevPlayed },
    });
    toast(err instanceof Error ? err.message : "观看状态更新失败，已还原");
  }
}
