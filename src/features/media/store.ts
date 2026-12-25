import { nextSession, record } from "../../lib/diagnostics";
import { signal } from "nsh";
import { CacheStore, SecretStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { fetchUserViews } from "../../lib/emby/client";
import {
  activeLibraryViews,
  activeServer,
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
import type { EmbyLibraryView } from "../../lib/emby/types";
import {
  loadDetailTrackerStatuses,
  syncPlaybackProgressToTrackers,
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
export const searchResults = signal<EmbyMediaItem[]>([]);

// L1 in-memory SWR caches (stale thresholds: 30s home/detail/favorites, 60s library grids)
const homeCache = new LruSwrCache<HomeSnapshot>(4, 30_000);
const libraryCache = new LruSwrCache<LibrarySnapshot>(32, 60_000);
const favoritesCache = new LruSwrCache<EmbyMediaItem[]>(4, 30_000);
const detailCache = new LruSwrCache<DetailSnapshot>(60, 30_000);

const inflightHome = new Set<string>();
const inflightLibrary = new Set<string>();
const inflightDetail = new Set<string>();

export function resetMediaCaches(): void {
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
  const token = SecretStore.getSecret(`emby:${srv.id}`);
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
  task: () => Promise<T>,
): Promise<T> {
  if (!showSkeletonIfSlow) {
    return task();
  }
  let shown = false;
  const timer = setTimeout(() => {
    shown = true;
    skeletonSignal.set(true);
  }, 300);

  try {
    return await task();
  } finally {
    clearTimeout(timer);
    if (shown) {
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

/**
 * Stale-While-Revalidate Home Loader:
 * 1. Paints immediately from L1 memory or L2 disk cache (`~/.cache/nexus/home_<id>.json`)
 * 2. Silently revalidates in the background when stale, updating signals in place without flicker.
 */
export async function loadHomeFeed(force = false): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = `home_${srv.id}`;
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
    const disk = parseJsonSafe<HomeSnapshot>(CacheStore.readCache(cacheKey));
    if (disk) {
      record("cache.disk", sid);
      applyHomeSnapshot(disk);
      // Mark disk snapshot as immediately stale so we revalidate silently in background
      homeCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  if (inflightHome.has(cacheKey)) return;
  inflightHome.add(cacheKey);

  try {
    await withDelayedSkeleton(showHomeSkeleton, !hasCache, async () => {
      let views = activeLibraryViews();
      if (views.length === 0 || force) {
        views = await fetchUserViews(
          session.url,
          session.userId,
          session.token,
          session.deviceId,
          session.deviceName,
        );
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
      CacheStore.writeCache(cacheKey, JSON.stringify(snap));
    });
  } catch (err) {
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : "加载首页内容失败");
    }
  } finally {
    inflightHome.delete(cacheKey);
  }
}

export async function loadLibraryFeed(parentId?: string, force = false): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const views = activeLibraryViews();
  const resolvedParent = parentId ?? (selectedLibraryId() || views[0]?.Id || "");
  if (resolvedParent !== selectedLibraryId()) {
    selectedLibraryId.set(resolvedParent);
  }

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = `lib_${srv.id}_${resolvedParent}_${librarySortBy()}_${libraryUnwatchedOnly()}`;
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
    const disk = parseJsonSafe<LibrarySnapshot>(CacheStore.readCache(cacheKey));
    if (disk) {
      record("cache.disk", sid);
      libraryItems.set(disk.items);
      libraryTotalCount.set(disk.totalCount);
      libraryCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  if (inflightLibrary.has(cacheKey)) return;
  inflightLibrary.add(cacheKey);

  try {
    await withDelayedSkeleton(showLibrarySkeleton, !hasCache, async () => {
      const res = await fetchLibraryItems(session, {
        parentId: resolvedParent || undefined,
        sortBy: librarySortBy(),
        unwatchedOnly: libraryUnwatchedOnly(),
        limit: 60,
      });
      libraryItems.set(res.items);
      libraryTotalCount.set(res.totalCount);
      libraryCache.set(cacheKey, res);
      record("library.refresh", sid, { ms: Date.now() - begin });
      CacheStore.writeCache(cacheKey, JSON.stringify(res));
    });
  } catch (err) {
    record("library.failed", sid, { ms: Date.now() - begin });
    if (!hasCache) {
      toast(err instanceof Error ? err.message : "加载媒体库失败");
    }
  } finally {
    inflightLibrary.delete(cacheKey);
  }
}

export async function loadFavoritesFeed(force = false): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const sid = nextSession();
  const begin = Date.now();
  const cacheKey = `fav_${srv.id}`;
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
    const disk = parseJsonSafe<EmbyMediaItem[]>(CacheStore.readCache(cacheKey));
    if (disk) {
      record("cache.disk", sid);
      favoriteItems.set(disk);
      favoritesCache.set(cacheKey, disk, 0);
      hasCache = true;
    }
  }

  try {
    const res = await fetchLibraryItems(session, { favoritesOnly: true, limit: 60 });
    favoriteItems.set(res.items);
    favoritesCache.set(cacheKey, res.items);
    record("library.refresh", sid, { ms: Date.now() - begin });
    CacheStore.writeCache(cacheKey, JSON.stringify(res.items));
  } catch (err) {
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
  const session = currentSessionAuth();
  if (!srv || !session) return;

  const cacheKey = `detail_${srv.id}_${itemId}`;
  let hasFullCache = false;

  const mem = detailCache.get(cacheKey);
  if (mem) {
    detailItem.set(mem.data.item);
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

  if (inflightDetail.has(cacheKey)) return;
  inflightDetail.add(cacheKey);

  try {
    await withDelayedSkeleton(showDetailSkeleton, !hasFullCache && !detailItem(), async () => {
      const [item, similar] = await Promise.all([
        fetchItemDetail(session, itemId),
        fetchSimilarItems(session, itemId, 14),
      ]);
      const episodes = item.Type === "Series" ? await fetchSeriesEpisodes(session, item.Id) : [];
      detailItem.set(item);
      detailEpisodes.set(episodes);
      detailSimilar.set(similar);
      detailCache.set(cacheKey, { item, episodes, similar });
      void loadDetailTrackerStatuses(item);
    });
  } catch (err) {
    if (!hasFullCache) {
      toast(err instanceof Error ? err.message : "加载影片详情失败");
    }
  } finally {
    inflightDetail.delete(cacheKey);
  }
}

export async function runGlobalSearch(query: string): Promise<void> {
  const session = currentSessionAuth();
  if (!session || !query.trim()) {
    searchResults.set([]);
    return;
  }
  try {
    const items = await searchEmbyItems(session, query, 16);
    searchResults.set(items);
  } catch {
    searchResults.set([]);
  }
}

/** Optimistic favorite toggle (Vibe Design Tips 017) with rollback on error. */
export async function toggleDetailFavorite(): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  const current = detailItem();
  if (!srv || !session || !current) return;

  const prevFav = Boolean(current.UserData?.IsFavorite);
  const nextFav = !prevFav;
  const updated = {
    ...current,
    UserData: { ...(current.UserData ?? {}), IsFavorite: nextFav },
  };
  detailItem.set(updated);

  try {
    await setItemFavorite(session, current.Id, nextFav);
    const cacheKey = `detail_${srv.id}_${current.Id}`;
    const existing = detailCache.get(cacheKey);
    if (existing) {
      detailCache.set(cacheKey, { ...existing.data, item: updated });
    }
    favoritesCache.clear();
    toast(nextFav ? "已加入收藏" : "已取消收藏");
  } catch (err) {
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

  const prevPlayed = Boolean(current.UserData?.Played);
  const nextPlayed = !prevPlayed;
  const updated = {
    ...current,
    UserData: { ...(current.UserData ?? {}), Played: nextPlayed },
  };
  detailItem.set(updated);

  try {
    await setItemPlayed(session, current.Id, nextPlayed);
    const cacheKey = `detail_${srv.id}_${current.Id}`;
    const existing = detailCache.get(cacheKey);
    if (existing) {
      detailCache.set(cacheKey, { ...existing.data, item: updated });
    }
    toast(nextPlayed ? "已标记为看过" : "已标记为未看");
    if (nextPlayed) {
      void syncPlaybackProgressToTrackers(current, 1, { force: true });
    }
  } catch (err) {
    detailItem.set({
      ...current,
      UserData: { ...(current.UserData ?? {}), Played: prevPlayed },
    });
    toast(err instanceof Error ? err.message : "观看状态更新失败，已还原");
  }
}
