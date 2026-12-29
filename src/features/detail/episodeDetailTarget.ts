import type { MediaItem } from "../../lib/mediabrowser/media";

export interface DetailTargetResolution {
  readonly targetId: string;
  readonly focusEpisodeId: string | null;
}

export function resolveDetailTarget(
  itemId: string,
  item?: Pick<MediaItem, "Id" | "Type" | "SeriesId"> | null,
): DetailTargetResolution {
  if (item?.Type === "Episode" && item.SeriesId && item.SeriesId !== itemId) {
    return {
      targetId: item.SeriesId,
      focusEpisodeId: item.Id || itemId,
    };
  }
  return {
    targetId: itemId,
    focusEpisodeId: null,
  };
}

export interface EpisodeSelectionResult<T extends Pick<MediaItem, "Id" | "ParentIndexNumber" | "UserData">> {
  readonly seasonNumbers: number[];
  readonly activeSeason: number;
  readonly seasonEpisodes: T[];
  readonly activeEpisode: T | null;
}

export function resolveInitialEpisodeSelection<
  T extends Pick<MediaItem, "Id" | "ParentIndexNumber" | "UserData">,
>(
  allEpisodes: readonly T[],
  focusEpisodeId: string | null,
  selectedSeason: number | null,
  selectedEpisodeId: string | null,
): EpisodeSelectionResult<T> {
  const seasonNumbers = Array.from(
    new Set(allEpisodes.map((ep) => ep.ParentIndexNumber ?? 1)),
  ).sort((a, b) => {
    if (a === 0) return 1;
    if (b === 0) return -1;
    return a - b;
  });

  const focusedEp = focusEpisodeId
    ? (allEpisodes.find((ep) => ep.Id === focusEpisodeId) ?? null)
    : null;
  const focusedSeason = focusedEp ? (focusedEp.ParentIndexNumber ?? 1) : null;

  const activeSeason =
    selectedSeason !== null && seasonNumbers.includes(selectedSeason)
      ? selectedSeason
      : focusedSeason !== null && seasonNumbers.includes(focusedSeason)
        ? focusedSeason
        : (seasonNumbers[0] ?? 1);

  const seasonEpisodes = allEpisodes.filter(
    (ep) => (ep.ParentIndexNumber ?? 1) === activeSeason,
  );

  const activeEpisode =
    allEpisodes.length > 0
      ? ((selectedEpisodeId
          ? allEpisodes.find((ep) => ep.Id === selectedEpisodeId)
          : undefined) ??
        (selectedSeason === null && focusedEp ? focusedEp : undefined) ??
        seasonEpisodes.find((ep) => !ep.UserData?.Played) ??
        seasonEpisodes[0] ??
        allEpisodes[0])
      : null;

  return {
    seasonNumbers,
    activeSeason,
    seasonEpisodes,
    activeEpisode,
  };
}
