import { fetchUserViews } from "../../lib/mediabrowser/client";
import {
  buildImageUrl,
  fetchItemDetail,
  fetchLatestItems,
  fetchLibraryItems,
  fetchNextUpItems,
  fetchResumeItems,
  fetchSeriesEpisodes,
  fetchSimilarItems,
  hideItemFromResume,
  resolveLogoImageUrl,
  searchMediaItems,
  setItemFavorite,
  setItemPlayed,
  type MediaItem,
  type MediaSessionAuth,
} from "../../lib/mediabrowser/media";
import type { MediaLibraryView, MediaServerKind } from "../../lib/mediabrowser/types";
import type { Catalog, Collection, MediaCard, SourceIdentity } from "../catalog";

function seconds(ticks?: number): number | undefined {
  return ticks && ticks > 0 ? ticks / 10_000_000 : undefined;
}

export function toMediaBrowserCollection(
  kind: MediaServerKind,
  url: string,
  view: MediaLibraryView,
  source?: SourceIdentity,
): Collection {
  const tag = view.ImageTags?.Primary;
  return {
    id: view.Id,
    title: view.Name,
    cover: url && tag ? buildImageUrl(url, view.Id, "Primary", tag, 640, kind) : null,
    ...(source
      ? {
          sourceId: source.sourceId,
          sourceName: source.sourceName,
          serverKind: source.serverKind,
          userId: source.userId,
        }
      : {}),
  };
}

export function toMediaBrowserCard(
  kind: MediaServerKind,
  url: string,
  item: MediaItem,
  source?: SourceIdentity,
): MediaCard {
  const primary = item.ImageTags?.Primary;
  const backdrop = item.BackdropImageTags?.[0];
  return {
    id: item.Id,
    title: item.Name || item.OriginalTitle || item.Id,
    kind:
      item.Type === "Episode"
        ? "episode"
        : item.Type === "Series"
          ? "series"
          : item.Type === "Movie"
            ? "movie"
            : "other",
    series: item.SeriesName,
    season: item.ParentIndexNumber,
    episode: item.IndexNumber,
    year: item.ProductionYear,
    rating: item.CommunityRating,
    genres: item.Genres,
    tags: item.Tags,
    productionLocations: item.ProductionLocations,
    overview: item.Overview,
    progress: item.UserData?.PlayedPercentage,
    durationSeconds: seconds(item.RunTimeTicks),
    resumeSeconds: seconds(item.UserData?.PlaybackPositionTicks),
    isFavorite: Boolean(item.UserData?.IsFavorite),
    isPlayed: Boolean(item.UserData?.Played),
    lastPlayedDate: item.UserData?.LastPlayedDate,
    dateCreated: item.DateCreated,
    isSpecial: item.Type === "Episode" && item.ParentIndexNumber === 0,
    ...(source
      ? {
          sourceId: source.sourceId,
          sourceName: source.sourceName,
          serverKind: source.serverKind,
          userId: source.userId,
          sourceRef: { ...source, itemId: item.Id },
        }
      : {}),
    providerIds: item.ProviderIds,
    image(size) {
      if (!url) return null;
      if (size === "logo") {
        return resolveLogoImageUrl(url, item, 800, kind);
      }
      if (size !== "portrait" && backdrop) {
        return buildImageUrl(url, item.Id, "Backdrop", backdrop, size === "hero" ? 1920 : 640, kind);
      }
      const width = size === "hero" ? 1600 : size === "landscape" ? 640 : 480;
      return primary ? buildImageUrl(url, item.Id, "Primary", primary, width, kind) : null;
    },
  };
}

export function openMediaBrowserCatalog(
  kind: MediaServerKind,
  session: MediaSessionAuth,
  source?: SourceIdentity,
): Catalog<MediaItem, MediaLibraryView> {
  const typedSession: MediaSessionAuth = { ...session, kind };
  return {
    collections: () =>
      fetchUserViews(
        typedSession.url,
        typedSession.userId,
        typedSession.token,
        typedSession.deviceId,
        typedSession.deviceName,
        fetch,
        kind,
      ),
    async home(views) {
      const [resume, nextUp, latest, shelves] = await Promise.all([
        fetchResumeItems(typedSession, 12),
        fetchNextUpItems(typedSession, 12),
        fetchLatestItems(typedSession, 16),
        Promise.all(
          views.map(async (view) => {
            const items = await fetchLatestItems(typedSession, 16, view.Id).catch(() => []);
            return { view, items };
          }),
        ),
      ]);
      return { resume, nextUp, latest, shelves: shelves.filter((shelf) => shelf.items.length > 0) };
    },
    shelf: (view) => fetchLatestItems(typedSession, 16, view.Id),
    list: (query) => fetchLibraryItems(typedSession, query),
    detail: (id) => fetchItemDetail(typedSession, id),
    similar: (id) => fetchSimilarItems(typedSession, id, 14).catch(() => []),
    episodes: async (item) => (item.Type === "Series" ? fetchSeriesEpisodes(typedSession, item.Id) : []),
    setFavorite: (id, value) => setItemFavorite(typedSession, id, value),
    setPlayed: (id, value) => setItemPlayed(typedSession, id, value),
    hideFromResume: (id) => hideItemFromResume(typedSession, id),
    async search(query) {
      const items = await searchMediaItems(typedSession, query, 16);
      return items.map((item) => toMediaBrowserCard(kind, typedSession.url, item, source));
    },
  };
}

export function toCollection(
  url: string,
  view: MediaLibraryView,
  source?: SourceIdentity,
): Collection {
  return toMediaBrowserCollection("emby", url, view, source);
}

export function toMediaCard(
  url: string,
  item: MediaItem,
  source?: SourceIdentity,
): MediaCard {
  return toMediaBrowserCard("emby", url, item, source);
}

export function openEmbyCatalog(
  session: MediaSessionAuth,
  source?: SourceIdentity,
): Catalog<MediaItem, MediaLibraryView> {
  return openMediaBrowserCatalog("emby", session, source);
}
