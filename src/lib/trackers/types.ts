import type { FetchLike } from "../emby/client";
import type { EmbyMediaItem } from "../emby/media";

export type TrackerId = "anilist" | "bangumi" | "mal";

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
    item: EmbyMediaItem,
    token: string,
    fetcher?: FetchLike,
  ): Promise<TrackerMatchResult | null>;
  searchCandidates(
    query: string,
    token: string,
    fetcher?: FetchLike,
  ): Promise<TrackerSearchCandidate[]>;
  pullStatus(
    remoteId: string,
    token: string,
    fetcher?: FetchLike,
  ): Promise<TrackerEntryStatus | null>;
  pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher?: FetchLike,
  ): Promise<TrackerEntryStatus>;
}

/** Extracts a case-insensitive ProviderId from an Emby item. */
export function pickProviderId(
  item: Pick<EmbyMediaItem, "ProviderIds">,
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

/** Returns the best search query string for an Emby Movie/Series/Episode. */
export function resolveTrackerSearchQuery(item: EmbyMediaItem): string {
  if (item.Type === "Episode" && item.SeriesName?.trim()) {
    return item.SeriesName.trim();
  }
  return (item.OriginalTitle?.trim() || item.Name?.trim() || "").trim();
}
