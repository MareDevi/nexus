import { fetchUserViews, type FetchLike } from "../../lib/mediabrowser/client";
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

export interface CatalogHomeErrors {
  resume?: string;
  nextUp?: string;
  latest?: string;
  shelves: Record<string, string>;
}

export interface MediaBrowserHomeResult {
  resume: MediaItem[];
  nextUp: MediaItem[];
  latest: MediaItem[];
  shelves: { view: MediaLibraryView; items: MediaItem[] }[];
  errors?: CatalogHomeErrors;
}

export function readCatalogHomeErrors(result: unknown): CatalogHomeErrors | undefined {
  if (!result || typeof result !== "object" || !("errors" in result)) return undefined;
  const errors = result.errors;
  if (!errors || typeof errors !== "object") return undefined;
  return errors as CatalogHomeErrors;
}

function errorHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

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
  fetcher: FetchLike = fetch,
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
        fetcher,
        kind,
      ),
    async home(views) {
      const errors: CatalogHomeErrors = { shelves: {} };
      const authErrors: unknown[] = [];
      const recordError = (column: keyof Omit<CatalogHomeErrors, "shelves">, error: unknown) => {
        const status = errorHttpStatus(error);
        if (status === 401 || status === 403) {
          authErrors.push(error);
          return;
        }
        errors[column] = error instanceof Error ? error.message : String(error);
      };
      const settle = async <T>(column: keyof Omit<CatalogHomeErrors, "shelves">, task: () => Promise<T>, fallback: T) => {
        try {
          return await task();
        } catch (error) {
          recordError(column, error);
          return fallback;
        }
      };

      const [resume, nextUp, latest, shelfResults] = await Promise.all([
        settle("resume", () => fetchResumeItems(typedSession, 12, fetcher), [] as MediaItem[]),
        settle("nextUp", () => fetchNextUpItems(typedSession, 12, fetcher), [] as MediaItem[]),
        settle("latest", () => fetchLatestItems(typedSession, 16, undefined, fetcher), [] as MediaItem[]),
        Promise.all(
          views.map(async (view) => {
            try {
              const items = await fetchLatestItems(typedSession, 16, view.Id, fetcher);
              return { view, items };
            } catch (error) {
              const status = errorHttpStatus(error);
              if (status === 401 || status === 403) {
                authErrors.push(error);
              } else {
                errors.shelves[view.Id] = error instanceof Error ? error.message : String(error);
              }
              return null;
            }
          }),
        ),
      ]);
      if (authErrors.length > 0) throw authErrors[0];
      const shelves = shelfResults.filter(
        (shelf): shelf is { view: MediaLibraryView; items: MediaItem[] } =>
          shelf !== null && shelf.items.length > 0,
      );
      const hasErrors =
        Boolean(errors.resume || errors.nextUp || errors.latest) ||
        Object.keys(errors.shelves).length > 0;
      const result: MediaBrowserHomeResult = {
        resume,
        nextUp,
        latest,
        shelves,
        ...(hasErrors ? { errors } : {}),
      };
      return result;
    },
    shelf: (view) => fetchLatestItems(typedSession, 16, view.Id, fetcher),
    list: (query) => fetchLibraryItems(typedSession, query, fetcher),
    detail: (id) => fetchItemDetail(typedSession, id, fetcher),
    similar: (id) => fetchSimilarItems(typedSession, id, 14, fetcher),
    episodes: async (item) => (item.Type === "Series" ? fetchSeriesEpisodes(typedSession, item.Id, fetcher) : []),
    setFavorite: (id, value) => setItemFavorite(typedSession, id, value, fetcher),
    setPlayed: (id, value) => setItemPlayed(typedSession, id, value, fetcher),
    hideFromResume: (id) => hideItemFromResume(typedSession, id, fetcher),
    async search(query) {
      const items = await searchMediaItems(typedSession, query, 16, fetcher);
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
