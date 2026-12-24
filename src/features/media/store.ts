import { signal } from "nsh";
import { SecretStore } from "nexus-native";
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

export interface LibraryShelf {
  view: EmbyLibraryView;
  items: EmbyMediaItem[];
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

const homeLoadedServerId = signal<string | null>(null);
const libraryLoadedKey = signal<string | null>(null);
const favoritesLoadedServerId = signal<string | null>(null);

export function resetMediaCaches(): void {
  homeLoadedServerId.set(null);
  libraryLoadedKey.set(null);
  favoritesLoadedServerId.set(null);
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
 * Only show Skeleton if loading lasts >300ms; once shown, avoid rapid flicker.
 */
async function withDelayedSkeleton<T>(
  skeletonSignal: { set(v: boolean): void },
  task: () => Promise<T>,
): Promise<T> {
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

export async function loadHomeFeed(force = false): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  if (!srv || !session) return;
  if (!force && homeLoadedServerId() === srv.id && (latestItems().length > 0 || homeShelves().length > 0)) {
    return;
  }
  try {
    await withDelayedSkeleton(showHomeSkeleton, async () => {
      let views = activeLibraryViews();
      if (views.length === 0) {
        views = await fetchUserViews(
          session.url,
          session.userId,
          session.token,
          session.deviceId,
          session.deviceName,
        );
        activeLibraryViews.set(views);
      }

      const [resume, nextUp, latest, shelves] = await Promise.all([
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
      resumeItems.set(resume);
      nextUpItems.set(nextUp);
      latestItems.set(latest);
      homeShelves.set(shelves.filter((s) => s.items.length > 0));
      homeLoadedServerId.set(srv.id);
    });
  } catch (err) {
    toast(err instanceof Error ? err.message : "加载首页内容失败");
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

  const cacheKey = `${srv.id}:${resolvedParent}:${librarySortBy()}:${libraryUnwatchedOnly()}`;
  if (!force && libraryLoadedKey() === cacheKey && libraryItems().length > 0) {
    return;
  }

  try {
    await withDelayedSkeleton(showLibrarySkeleton, async () => {
      const res = await fetchLibraryItems(session, {
        parentId: resolvedParent || undefined,
        sortBy: librarySortBy(),
        unwatchedOnly: libraryUnwatchedOnly(),
        limit: 60,
      });
      libraryItems.set(res.items);
      libraryTotalCount.set(res.totalCount);
      libraryLoadedKey.set(cacheKey);
    });
  } catch (err) {
    toast(err instanceof Error ? err.message : "加载媒体库失败");
  }
}

export async function loadFavoritesFeed(force = false): Promise<void> {
  const srv = activeServer();
  const session = currentSessionAuth();
  if (!srv || !session) return;
  if (!force && favoritesLoadedServerId() === srv.id) {
    return;
  }
  try {
    const res = await fetchLibraryItems(session, { favoritesOnly: true, limit: 60 });
    favoriteItems.set(res.items);
    favoritesLoadedServerId.set(srv.id);
  } catch (err) {
    toast(err instanceof Error ? err.message : "加载收藏失败");
  }
}

export async function loadMediaDetail(itemId: string): Promise<void> {
  const session = currentSessionAuth();
  if (!session) return;
  detailEpisodes.set([]);
  detailSimilar.set([]);
  try {
    await withDelayedSkeleton(showDetailSkeleton, async () => {
      const [item, similar] = await Promise.all([
        fetchItemDetail(session, itemId),
        fetchSimilarItems(session, itemId, 14),
      ]);
      detailItem.set(item);
      detailSimilar.set(similar);
      if (item.Type === "Series") {
        const eps = await fetchSeriesEpisodes(session, item.Id);
        detailEpisodes.set(eps);
      }
    });
  } catch (err) {
    toast(err instanceof Error ? err.message : "加载影片详情失败");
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
  const session = currentSessionAuth();
  const current = detailItem();
  if (!session || !current) return;

  const prevFav = Boolean(current.UserData?.IsFavorite);
  const nextFav = !prevFav;
  detailItem.set({
    ...current,
    UserData: { ...(current.UserData ?? {}), IsFavorite: nextFav },
  });

  try {
    await setItemFavorite(session, current.Id, nextFav);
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
  const session = currentSessionAuth();
  const current = detailItem();
  if (!session || !current) return;

  const prevPlayed = Boolean(current.UserData?.Played);
  const nextPlayed = !prevPlayed;
  detailItem.set({
    ...current,
    UserData: { ...(current.UserData ?? {}), Played: nextPlayed },
  });

  try {
    await setItemPlayed(session, current.Id, nextPlayed);
    toast(nextPlayed ? "已标记为看过" : "已标记为未看");
  } catch (err) {
    detailItem.set({
      ...current,
      UserData: { ...(current.UserData ?? {}), Played: prevPlayed },
    });
    toast(err instanceof Error ? err.message : "观看状态更新失败，已还原");
  }
}
