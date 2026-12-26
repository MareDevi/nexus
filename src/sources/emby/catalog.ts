import { buildEmbyImageUrl, type EmbyMediaItem } from "../../lib/emby/media";
import type { EmbyLibraryView } from "../../lib/emby/types";
import type { Collection, MediaCard } from "../catalog";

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
