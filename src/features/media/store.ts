import { currentCatalog } from "../../app/catalog";
import type { CatalogPage, MediaCard } from "../../sources/catalog";
import { nextSession, record } from "../../lib/diagnostics";
import { signal } from "nsh";
import { t } from "nsh/i18n";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { snapshotKey, invalidateSnapshots } from "../../lib/emby/snapshots";
import { activeLibraryViews, activeServer } from "../../lib/emby/store";
import type { EmbyMediaItem, LibrarySortKey } from "../../lib/emby/media";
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

export const showHomeSkeleton = signal<boolean>(false);
export const showLibrarySkeleton = signal<boolean>(false);
export const showDetailSkeleton = signal<boolean>(false);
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

export interface FavoriteToggleResult {
  status: "confirmed" | "failed" | "stale" | "noop";
  itemId?: string;
  favorite?: boolean;
}

interface FavoriteQueueEntry {
  confirmed: boolean;
  desired: boolean;
  inFlight: boolean;
  revision: number;
  waiters: Array<{ revision: number; resolve: (result: FavoriteToggleResult) => void }>;
}

const favoriteQueues = new Map<string, FavoriteQueueEntry>();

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
  for (const entry of favoriteQueues.values()) {
    for (const waiter of entry.waiters) waiter.resolve({ status: "stale" });
  }
  favoriteQueues.clear();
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

      const snap = { views, ...await catalog.home(views) };
      if (!current()) return;
      applyHomeSnapshot(snap);
      homeCache.set(cacheKey, snap);
      record("library.refresh", sid, { ms: Date.now() - begin });
      writeSnapshot(cacheKey, snap);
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
      const catalog = currentCatalog();
      if (!catalog) {
        searchState.set("failed");
        return;
      }
      const items = await catalog.search(query.trim());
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

  const updated: EmbyMediaItem = {
    ...current,
    UserData: { ...(current.UserData ?? {}), IsFavorite: nextFav },
  };
  detailItem.set(updated);

  let entry = favoriteQueues.get(queueKey);
  if (!entry) {
    entry = {
      confirmed: prevFav,
      desired: nextFav,
      inFlight: false,
      revision: 0,
      waiters: [],
    };
    favoriteQueues.set(queueKey, entry);
  } else {
    entry.desired = nextFav;
  }

  const myRevision = ++entry.revision;
  const resultPromise = new Promise<FavoriteToggleResult>((resolve) => {
    entry!.waiters.push({ revision: myRevision, resolve });
  });

  if (entry.inFlight) {
    return resultPromise;
  }

  entry.inFlight = true;
  const setFavorite = catalog.setFavorite;

  const flushWaiters = (status: "confirmed" | "failed", favorite: boolean) => {
    const waiters = entry!.waiters.splice(0);
    for (const waiter of waiters) {
      const waiterStatus =
        status === "confirmed" && waiter.revision !== entry!.revision ? "stale" : status;
      waiter.resolve({ status: waiterStatus, itemId, favorite });
    }
  };

  void (async () => {
    try {
      while (favoriteQueues.get(queueKey) === entry && entry.desired !== entry.confirmed) {
        const target = entry.desired;
        const attemptRevision = entry.revision;
        try {
          await setFavorite(itemId, target);
          if (favoriteQueues.get(queueKey) !== entry || activeServer() !== srv) {
            flushWaiters("failed", entry.confirmed);
            return;
          }
          entry.confirmed = target;
          invalidateLists(srv);

          const cacheKey = JSON.stringify([srv.id, srv.userId, itemId]);
          const existing = detailCache.get(cacheKey);
          const liveDetail = detailItem();
          if (existing) {
            detailCache.set(cacheKey, {
              ...existing.data,
              item: {
                ...existing.data.item,
                UserData: { ...(existing.data.item.UserData ?? {}), IsFavorite: target },
              },
            });
          }
          if (!target) {
            favoriteItems.set(favoriteItems().filter((item) => item.Id !== itemId));
          }
          if (entry.desired === entry.confirmed) {
            if (liveDetail?.Id === itemId) {
              toast(target ? t("library.favoriteAdded") : t("library.favoriteRemoved"));
            }
            flushWaiters("confirmed", target);
          }
        } catch (err) {
          if (favoriteQueues.get(queueKey) !== entry || activeServer() !== srv) {
            flushWaiters("failed", entry.confirmed);
            return;
          }
          if (entry.revision !== attemptRevision) {
            // User issued a newer intent while this attempt was in flight; continue loop.
            continue;
          }
          entry.desired = entry.confirmed;
          const liveDetail = detailItem();
          if (liveDetail?.Id === itemId) {
            detailItem.set({
              ...liveDetail,
              UserData: { ...(liveDetail.UserData ?? {}), IsFavorite: entry.confirmed },
            });
            toast(err instanceof Error ? err.message : t("library.favoriteFailed"));
          }
          flushWaiters("failed", entry.confirmed);
          return;
        }
      }
      if (entry.waiters.length > 0) {
        flushWaiters("confirmed", entry.confirmed);
      }
    } finally {
      entry.inFlight = false;
      if (favoriteQueues.get(queueKey) === entry && entry.waiters.length === 0) {
        favoriteQueues.delete(queueKey);
      }
    }
  })();

  return resultPromise;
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
    UserData: { ...(current.UserData ?? {}), Played: nextPlayed },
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
      UserData: { ...(current.UserData ?? {}), Played: prevPlayed },
    });
    toast(err instanceof Error ? err.message : t("library.playedFailed"));
  }
}
