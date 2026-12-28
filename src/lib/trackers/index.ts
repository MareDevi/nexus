import { anilistTracker } from "./anilist";
import { bangumiTracker } from "./bangumi";
import { malTracker } from "./mal";
import { simklTracker } from "./simkl";
import { traktTracker } from "./trakt";
import type { MediaTracker, TrackerId } from "./types";

export const TRACKER_ORDER: TrackerId[] = ["bangumi", "anilist", "mal", "trakt", "simkl"];

export const TRACKER_ADAPTERS: Record<TrackerId, MediaTracker> = {
  bangumi: bangumiTracker,
  anilist: anilistTracker,
  mal: malTracker,
  trakt: traktTracker,
  simkl: simklTracker,
};

export function getTrackerAdapter(id: TrackerId): MediaTracker {
  return TRACKER_ADAPTERS[id];
}

export * from "./types";
export * from "./pkce";
export { anilistTracker } from "./anilist";
export { bangumiTracker } from "./bangumi";
export { malTracker } from "./mal";
export { traktTracker } from "./trakt";
export { simklTracker } from "./simkl";
