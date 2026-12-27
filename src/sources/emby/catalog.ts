import { fetchUserViews } from "../../lib/emby/client";
import {
  buildEmbyImageUrl, fetchLatestItems, fetchLibraryItems, fetchNextUpItems, fetchResumeItems,
  fetchItemDetail, fetchSimilarItems, fetchSeriesEpisodes, hideItemFromResume, setItemFavorite, setItemPlayed,
  searchEmbyItems, type EmbyMediaItem, type EmbySessionAuth,
} from "../../lib/emby/media";
import type { EmbyLibraryView } from "../../lib/emby/types";
import type { Catalog, Collection, MediaCard } from "../catalog";

function seconds(ticks?: number): number | undefined {
  return ticks && ticks > 0 ? ticks / 10_000_000 : undefined;
}

export function toCollection(url: string, view: EmbyLibraryView): Collection {
  const tag = view.ImageTags?.Primary;
  return {
    id: view.Id,
    title: view.Name,
    cover: url && tag ? buildEmbyImageUrl(url, view.Id, "Primary", tag, 640) : null,
  };
}

export function toMediaCard(url: string, item: EmbyMediaItem): MediaCard {
  const primary = item.ImageTags?.Primary;
  const backdrop = item.BackdropImageTags?.[0];
  return {
    id: item.Id,
    title: item.Name || item.OriginalTitle || item.Id,
    kind: item.Type === "Episode" ? "episode" : item.Type === "Series" ? "series"
      : item.Type === "Movie" ? "movie" : "other",
    series: item.SeriesName,
    season: item.ParentIndexNumber,
    episode: item.IndexNumber,
    year: item.ProductionYear,
    rating: item.CommunityRating,
    genres: item.Genres,
    overview: item.Overview,
    progress: item.UserData?.PlayedPercentage,
    durationSeconds: seconds(item.RunTimeTicks),
    resumeSeconds: seconds(item.UserData?.PlaybackPositionTicks),
    isFavorite: Boolean(item.UserData?.IsFavorite),
    isPlayed: Boolean(item.UserData?.Played),
    image(size) {
      if (!url) return null;
      if (size !== "portrait" && backdrop) {
        return buildEmbyImageUrl(url, item.Id, "Backdrop", backdrop, size === "hero" ? 1920 : 640);
      }
      const width = size === "hero" ? 1600 : size === "landscape" ? 640 : 480;
      return primary ? buildEmbyImageUrl(url, item.Id, "Primary", primary, width) : null;
    },
  };
}

export function openEmbyCatalog(session: EmbySessionAuth): Catalog<EmbyMediaItem, EmbyLibraryView> {
  return {
    collections: () => fetchUserViews(
      session.url, session.userId, session.token, session.deviceId, session.deviceName,
    ),
    async home(views) {
      const [resume, nextUp, latest, shelves] = await Promise.all([
        fetchResumeItems(session, 12),
        fetchNextUpItems(session, 12),
        fetchLatestItems(session, 16),
        Promise.all(views.map(async view => {
          const items = await fetchLatestItems(session, 16, view.Id).catch(() => []);
          return { view, items };
        })),
      ]);
      return { resume, nextUp, latest, shelves: shelves.filter(shelf => shelf.items.length > 0) };
    },
    shelf: view => fetchLatestItems(session, 16, view.Id),
    list: query => fetchLibraryItems(session, query),
    detail: id => fetchItemDetail(session, id),
    similar: id => fetchSimilarItems(session, id, 14).catch(() => []),
    episodes: async item => item.Type === "Series" ? fetchSeriesEpisodes(session, item.Id) : [],
    setFavorite: (id, value) => setItemFavorite(session, id, value),
    setPlayed: (id, value) => setItemPlayed(session, id, value),
    hideFromResume: (id) => hideItemFromResume(session, id),
    async search(query) {
      const items = await searchEmbyItems(session, query, 16);
      return items.map(item => toMediaCard(session.url, item));
    },
  };
}
