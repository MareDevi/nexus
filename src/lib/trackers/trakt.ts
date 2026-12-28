import { t } from "nsh/i18n";
import type { FetchLike } from "../http";
import type { WorkMetadata } from "../../sources/catalog";
import {
  pickProviderId,
  resolveTrackerSearchQuery,
  type AuthorizeUrlResult,
  type MediaTracker,
  type TrackerAccountConfig,
  type TrackerEntryStatus,
  type TrackerMatchResult,
  type TrackerProgressUpdate,
  type TrackerScrobbleEvent,
  type TrackerScrobblePayload,
  type TrackerSearchCandidate,
  type TrackerTokenBundle,
  type TrackerWatchedRecord,
} from "./types";

const TRAKT_API_BASE = "https://api.trakt.tv";
const TRAKT_AUTH_URL = "https://trakt.tv/oauth/authorize";
const TRAKT_TOKEN_URL = "https://api.trakt.tv/oauth/token";

function traktHeaders(token: string, clientId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "trakt-api-version": "2",
  };
  if (clientId?.trim()) {
    headers["trakt-api-key"] = clientId.trim();
  }
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

interface TraktIds {
  trakt?: number;
  imdb?: string;
  tmdb?: number;
  tvdb?: number;
}

interface TraktSearchRow {
  type?: "movie" | "show" | string;
  movie?: { title?: string; year?: number; ids?: TraktIds };
  show?: { title?: string; year?: number; ids?: TraktIds };
}

export function encodeTraktRemoteId(mediaType: "movie" | "show", traktId: number): string {
  return `${mediaType}:${traktId}`;
}

export function parseTraktRemoteId(raw: string): { mediaType: "movie" | "show"; traktId: number } | null {
  const m = /^(movie|show):([1-9]\d*)$/.exec(raw.trim());
  if (!m) return null;
  return {
    mediaType: m[1] as "movie" | "show",
    traktId: Number(m[2]),
  };
}

function buildTraktIdsFromWork(item: WorkMetadata, remoteId?: string): TraktIds {
  const ids: TraktIds = {};
  const parsed = remoteId ? parseTraktRemoteId(remoteId) : null;
  if (parsed) ids.trakt = parsed.traktId;
  const imdb = pickProviderId(item, ["Imdb", "ImdbId"]);
  if (imdb) ids.imdb = imdb;
  const tmdb = pickProviderId(item, ["Tmdb", "TmdbId"]);
  if (tmdb && /^\d+$/.test(tmdb)) ids.tmdb = Number(tmdb);
  const tvdb = pickProviderId(item, ["Tvdb", "TvdbId"]);
  if (tvdb && /^\d+$/.test(tvdb)) ids.tvdb = Number(tvdb);
  return ids;
}

function rowToCandidate(row: TraktSearchRow): TrackerSearchCandidate | null {
  if (row.type === "movie" && row.movie?.ids?.trakt) {
    return {
      remoteId: encodeTraktRemoteId("movie", row.movie.ids.trakt),
      title: row.movie.title ?? `#${row.movie.ids.trakt}`,
      year: row.movie.year,
      mediaType: "movie",
    };
  }
  if (row.type === "show" && row.show?.ids?.trakt) {
    return {
      remoteId: encodeTraktRemoteId("show", row.show.ids.trakt),
      title: row.show.title ?? `#${row.show.ids.trakt}`,
      year: row.show.year,
      mediaType: "show",
    };
  }
  return null;
}

export const traktTracker: MediaTracker = {
  id: "trakt",
  displayName: "Trakt",
  defaultRedirectPort: 43824,
  supportsScrobble: true,

  buildAuthorizeUrl(config: TrackerAccountConfig, state: string): AuthorizeUrlResult {
    const port = config.redirectPort || 43824;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId.trim(),
      redirect_uri: redirectUri,
      state,
    });
    return {
      url: `${TRAKT_AUTH_URL}?${params.toString()}`,
      redirectUri,
      state,
    };
  },

  async exchangeCode(
    config: TrackerAccountConfig,
    code: string,
    redirectUri: string,
    _codeVerifier?: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerTokenBundle> {
    const res = await fetcher(TRAKT_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        code,
        client_id: config.clientId.trim(),
        client_secret: (config.clientSecret ?? "").trim(),
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorRequest", { status: res.status }));
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error(t("tracker.errorEmpty"));
    }
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    };
  },

  async matchItem(
    item: WorkMetadata,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerMatchResult | null> {
    const headers = traktHeaders(token, clientId);
    const wantMovie = item.Type === "Movie";
    const idLookups: Array<[string, string | null]> = [
      ["imdb", pickProviderId(item, ["Imdb", "ImdbId"])],
      ["tmdb", pickProviderId(item, ["Tmdb", "TmdbId"])],
      ["tvdb", pickProviderId(item, ["Tvdb", "TvdbId"])],
    ];

    for (const [idType, idVal] of idLookups) {
      if (!idVal) continue;
      const typeFilter = wantMovie ? "movie" : "show";
      const res = await fetcher(
        `${TRAKT_API_BASE}/search/${idType}/${encodeURIComponent(idVal)}?type=${typeFilter}`,
        { method: "GET", headers },
      ).catch(() => null);
      if (!res?.ok) continue;
      const rows = (await res.json()) as TraktSearchRow[];
      const cand = Array.isArray(rows) ? rows.map(rowToCandidate).find(Boolean) : null;
      if (cand) {
        return {
          trackerId: "trakt",
          remoteId: cand.remoteId,
          title: cand.title,
          year: cand.year,
          matchedBy: "providerId",
        };
      }
    }

    const query = resolveTrackerSearchQuery(item);
    if (!query) return null;
    const candidates = await this.searchCandidates(query, token, fetcher, clientId);
    const best = candidates.find((c) => (wantMovie ? c.mediaType === "movie" : c.mediaType === "show")) ?? candidates[0];
    if (!best) return null;
    return {
      trackerId: "trakt",
      remoteId: best.remoteId,
      title: best.title,
      year: best.year,
      matchedBy: "search",
    };
  },

  async searchCandidates(
    query: string,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerSearchCandidate[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const res = await fetcher(
      `${TRAKT_API_BASE}/search/movie,show?query=${encodeURIComponent(trimmed)}&limit=10`,
      { method: "GET", headers: traktHeaders(token, clientId) },
    );
    if (!res.ok) return [];
    const rows = (await res.json()) as TraktSearchRow[];
    if (!Array.isArray(rows)) return [];
    return rows.map(rowToCandidate).filter((c): c is TrackerSearchCandidate => Boolean(c));
  },

  async pullStatus(
    remoteId: string,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerEntryStatus | null> {
    const parsed = parseTraktRemoteId(remoteId);
    if (!parsed) return null;
    const headers = traktHeaders(token, clientId);
    if (parsed.mediaType === "movie") {
      const res = await fetcher(`${TRAKT_API_BASE}/sync/watched/movies`, { method: "GET", headers });
      if (!res.ok) return null;
      const rows = (await res.json()) as Array<{ plays?: number; movie?: { title?: string; ids?: TraktIds } }>;
      const match = Array.isArray(rows)
        ? rows.find((r) => r.movie?.ids?.trakt === parsed.traktId)
        : undefined;
      return {
        trackerId: "trakt",
        remoteId,
        title: match?.movie?.title,
        status: match && (match.plays ?? 0) > 0 ? "completed" : "planning",
        progress: match && (match.plays ?? 0) > 0 ? 1 : 0,
        totalEpisodes: 1,
        score: 0,
      };
    }

    const res = await fetcher(`${TRAKT_API_BASE}/shows/${parsed.traktId}/progress/watched`, {
      method: "GET",
      headers,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { aired?: number; completed?: number };
    const completed = data.completed ?? 0;
    const aired = data.aired ?? 0;
    return {
      trackerId: "trakt",
      remoteId,
      status: aired > 0 && completed >= aired ? "completed" : completed > 0 ? "watching" : "planning",
      progress: completed,
      totalEpisodes: aired || undefined,
      score: 0,
    };
  },

  async pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerEntryStatus> {
    const parsed = parseTraktRemoteId(remoteId);
    if (!parsed) {
      throw new Error(t("tracker.errorEmpty"));
    }
    const headers = traktHeaders(token, clientId);
    if (update.status === "completed" || (update.progress ?? 0) > 0) {
      const body =
        parsed.mediaType === "movie"
          ? { movies: [{ ids: { trakt: parsed.traktId } }] }
          : { shows: [{ ids: { trakt: parsed.traktId } }] };
      const res = await fetcher(`${TRAKT_API_BASE}/sync/history`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(t("tracker.errorRequest", { status: res.status }));
      }
    }
    return {
      trackerId: "trakt",
      remoteId,
      status: update.status ?? "watching",
      progress: update.progress ?? 0,
      score: update.score ?? 0,
      updatedAt: Date.now(),
    };
  },

  async scrobble(
    event: TrackerScrobbleEvent,
    payload: TrackerScrobblePayload,
    config: TrackerAccountConfig,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<boolean> {
    const ids = buildTraktIdsFromWork(payload.item, payload.remoteId);
    if (!ids.trakt && !ids.imdb && !ids.tmdb && !ids.tvdb) {
      return false;
    }
    const progress = Math.max(0, Math.min(100, Math.round(payload.progressPercent * 100) / 100));
    const isEpisode =
      payload.item.Type === "Episode" &&
      typeof payload.item.IndexNumber === "number" &&
      payload.item.IndexNumber > 0;

    const body = isEpisode
      ? {
          show: { ids },
          episode: {
            season: payload.item.ParentIndexNumber ?? 1,
            number: payload.item.IndexNumber,
          },
          progress,
        }
      : {
          movie: { ids },
          progress,
        };

    const res = await fetcher(`${TRAKT_API_BASE}/scrobble/${event}`, {
      method: "POST",
      headers: traktHeaders(token, config.clientId),
      body: JSON.stringify(body),
    });
    return res.ok;
  },

  async pullWatchedHistory(
    config: TrackerAccountConfig,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerWatchedRecord[]> {
    const headers = traktHeaders(token, config.clientId);
    const [moviesRes, showsRes] = await Promise.all([
      fetcher(`${TRAKT_API_BASE}/sync/watched/movies`, { method: "GET", headers }).catch(() => null),
      fetcher(`${TRAKT_API_BASE}/sync/watched/shows`, { method: "GET", headers }).catch(() => null),
    ]);
    const records: TrackerWatchedRecord[] = [];
    if (moviesRes?.ok) {
      const movies = (await moviesRes.json()) as Array<{ movie?: { ids?: TraktIds } }>;
      for (const row of Array.isArray(movies) ? movies : []) {
        const ids = row.movie?.ids;
        if (!ids?.trakt) continue;
        records.push({
          mediaType: "movie",
          remoteId: encodeTraktRemoteId("movie", ids.trakt),
          imdbId: ids.imdb,
          tmdbId: ids.tmdb ? String(ids.tmdb) : undefined,
          completed: true,
        });
      }
    }
    if (showsRes?.ok) {
      const shows = (await showsRes.json()) as Array<{
        show?: { ids?: TraktIds };
        seasons?: Array<{ number?: number; episodes?: Array<{ number?: number }> }>;
      }>;
      for (const row of Array.isArray(shows) ? shows : []) {
        const ids = row.show?.ids;
        if (!ids?.trakt) continue;
        const watchedEpisodes: Array<{ season: number; episode: number }> = [];
        for (const s of row.seasons ?? []) {
          if (typeof s.number !== "number") continue;
          for (const e of s.episodes ?? []) {
            if (typeof e.number === "number") {
              watchedEpisodes.push({ season: s.number, episode: e.number });
            }
          }
        }
        records.push({
          mediaType: "show",
          remoteId: encodeTraktRemoteId("show", ids.trakt),
          imdbId: ids.imdb,
          tmdbId: ids.tmdb ? String(ids.tmdb) : undefined,
          tvdbId: ids.tvdb ? String(ids.tvdb) : undefined,
          watchedEpisodes,
        });
      }
    }
    return records;
  },
};
