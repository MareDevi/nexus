import type { FetchLike } from "../http";
import type { WorkMetadata } from "../../sources/catalog";

export type TrackerId = "anilist" | "bangumi" | "mal" | "trakt" | "simkl";

export type TrackerScrobbleEvent = "start" | "pause" | "stop";

export interface TrackerScrobblePayload {
  item: WorkMetadata;
  progressPercent: number;
  remoteId?: string;
}

export interface TrackerWatchedRecord {
  mediaType: "movie" | "show" | "anime";
  remoteId: string;
  imdbId?: string;
  tmdbId?: string;
  tvdbId?: string;
  watchedEpisodes?: Array<{ season: number; episode: number }>;
  completed?: boolean;
}

export const TRACKER_STATUSES = ["planning", "watching", "completed", "paused", "dropped"] as const;
export type TrackerWatchStatus = typeof TRACKER_STATUSES[number];

export interface TrackerTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

export interface TrackerAccountConfig {
  id: TrackerId;
  enabled: boolean;
  clientId: string;
  clientSecret?: string;
  redirectPort: number;
  expiresAt?: number;
  username?: string;
}

export interface TrackerMatchResult {
  trackerId: TrackerId;
  remoteId: string;
  title: string;
  year?: number;
  totalEpisodes?: number;
  matchedBy: "providerId" | "search" | "manual";
}

export interface TrackerSearchCandidate {
  remoteId: string;
  title: string;
  originalTitle?: string;
  year?: number;
  totalEpisodes?: number;
  mediaType?: string;
}

export interface TrackerEntryStatus {
  trackerId: TrackerId;
  remoteId: string;
  title?: string;
  status: TrackerWatchStatus;
  progress: number;
  totalEpisodes?: number;
  score: number;
  updatedAt?: number;
}

export interface TrackerProgressUpdate {
  status?: TrackerWatchStatus;
  progress?: number;
  score?: number;
}

export interface TrackerRetryJob {
  id: string;
  trackerId: TrackerId;
  embyItemId: string;
  remoteId: string;
  title: string;
  update: TrackerProgressUpdate;
  attempts: number;
  lastError?: string;
  createdAt: number;
  /** Source/account scope for retry isolation; persisted via the source row. */
  sourceId?: string;
  userId?: string;
}

export interface TrackerPreferences {
  autoSyncEnabled: boolean;
  autoSyncThresholdPercent: number;
  accounts: Record<TrackerId, TrackerAccountConfig>;
  /** Emby Series/Movie itemId -> { anilist?: remoteId, bangumi?: remoteId, mal?: remoteId } */
  bindings: Record<string, Partial<Record<TrackerId, string>>>;
  bindingOwners?: Partial<Record<TrackerId, string>>;
  retryQueue: TrackerRetryJob[];
  /** Kept for explicit reconciliation once source and platform identities are verified. */
  pending?: Array<Pick<TrackerPreferences, "bindings" | "retryQueue">>;
}

export interface AuthorizeUrlResult {
  url: string;
  redirectUri: string;
  state: string;
  codeVerifier?: string;
}

export interface MediaTracker {
  readonly id: TrackerId;
  readonly displayName: string;
  readonly defaultRedirectPort: number;
  readonly supportsScrobble?: boolean;
  buildAuthorizeUrl(
    config: TrackerAccountConfig,
    state: string,
    codeVerifier?: string,
  ): AuthorizeUrlResult;
  exchangeCode(
    config: TrackerAccountConfig,
    code: string,
    redirectUri: string,
    codeVerifier?: string,
    fetcher?: FetchLike,
  ): Promise<TrackerTokenBundle>;
  matchItem(
    item: WorkMetadata,
    token: string,
    fetcher?: FetchLike,
    clientId?: string,
  ): Promise<TrackerMatchResult | null>;
  searchCandidates(
    query: string,
    token: string,
    fetcher?: FetchLike,
    clientId?: string,
  ): Promise<TrackerSearchCandidate[]>;
  pullStatus(
    remoteId: string,
    token: string,
    fetcher?: FetchLike,
    clientId?: string,
  ): Promise<TrackerEntryStatus | null>;
  pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher?: FetchLike,
    clientId?: string,
  ): Promise<TrackerEntryStatus>;
  scrobble?(
    event: TrackerScrobbleEvent,
    payload: TrackerScrobblePayload,
    config: TrackerAccountConfig,
    token: string,
    fetcher?: FetchLike,
  ): Promise<boolean>;
  pullWatchedHistory?(
    config: TrackerAccountConfig,
    token: string,
    fetcher?: FetchLike,
  ): Promise<TrackerWatchedRecord[]>;
}

/** Extracts a case-insensitive ProviderId from a work. */
export function pickProviderId(
  item: Pick<WorkMetadata, "ProviderIds">,
  keys: string[],
): string | null {
  const map = item.ProviderIds;
  if (!map) return null;
  const lowered = new Map<string, string>();
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === "string" && v.trim()) {
      lowered.set(k.toLowerCase(), v.trim());
    }
  }
  for (const key of keys) {
    const found = lowered.get(key.toLowerCase());
    if (found) return found;
  }
  return null;
}

/** Returns the best search query string for a movie, series or episode. */
export function resolveTrackerSearchQuery(item: WorkMetadata): string {
  if (item.Type === "Episode" && item.SeriesName?.trim()) {
    return item.SeriesName.trim();
  }
  return (item.OriginalTitle?.trim() || item.Name?.trim() || "").trim();
}
