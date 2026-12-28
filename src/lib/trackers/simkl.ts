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

const SIMKL_API_BASE = "https://api.simkl.com";
const SIMKL_AUTH_URL = "https://simkl.com/oauth/authorize";
const SIMKL_TOKEN_URL = "https://api.simkl.com/oauth/token";

function simklHeaders(token: string, clientId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (clientId?.trim()) {
    headers["simkl-api-key"] = clientId.trim();
  }
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

interface SimklIds {
  simkl?: number;
  simkl_id?: number;
  imdb?: string;
  tmdb?: string;
  tvdb?: string;
  mal?: string;
}

interface SimklSearchItem {
  type?: string;
  title?: string;
  year?: number;
  ids?: SimklIds;
}

export function encodeSimklRemoteId(mediaType: "movie" | "show" | "anime", simklId: number): string {
  return `${mediaType}:${simklId}`;
}

export function parseSimklRemoteId(
  raw: string,
): { mediaType: "movie" | "show" | "anime"; simklId: number } | null {
  const m = /^(movie|show|anime):([1-9]\d*)$/.exec(raw.trim());
  if (!m) return null;
  return {
    mediaType: m[1] as "movie" | "show" | "anime",
    simklId: Number(m[2]),
  };
}

function buildSimklIdsFromWork(item: WorkMetadata, remoteId?: string): Record<string, string | number> {
  const ids: Record<string, string | number> = {};
  const parsed = remoteId ? parseSimklRemoteId(remoteId) : null;
  if (parsed) ids.simkl = parsed.simklId;
  const imdb = pickProviderId(item, ["Imdb", "ImdbId"]);
  if (imdb) ids.imdb = imdb;
  const tmdb = pickProviderId(item, ["Tmdb", "TmdbId"]);
  if (tmdb) ids.tmdb = tmdb;
  const tvdb = pickProviderId(item, ["Tvdb", "TvdbId"]);
  if (tvdb) ids.tvdb = tvdb;
  const mal = pickProviderId(item, ["MyAnimeList", "Mal", "MalId"]);
  if (mal) ids.mal = mal;
  return ids;
}

export const simklTracker: MediaTracker = {
  id: "simkl",
  displayName: "Simkl",
  defaultRedirectPort: 43825,
  supportsScrobble: true,

  buildAuthorizeUrl(config: TrackerAccountConfig, state: string): AuthorizeUrlResult {
    const port = config.redirectPort || 43825;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId.trim(),
      redirect_uri: redirectUri,
      state,
    });
    return {
      url: `${SIMKL_AUTH_URL}?${params.toString()}`,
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
    const res = await fetcher(SIMKL_TOKEN_URL, {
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
    const data = (await res.json()) as { access_token?: string };
    if (!data.access_token) {
      throw new Error(t("tracker.errorEmpty"));
    }
    return { accessToken: data.access_token };
  },

  async matchItem(
    item: WorkMetadata,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerMatchResult | null> {
    const headers = simklHeaders(token, clientId);
    const params = new URLSearchParams();
    const imdb = pickProviderId(item, ["Imdb", "ImdbId"]);
    const tmdb = pickProviderId(item, ["Tmdb", "TmdbId"]);
    const tvdb = pickProviderId(item, ["Tvdb", "TvdbId"]);
    const mal = pickProviderId(item, ["MyAnimeList", "Mal", "MalId"]);
    if (imdb) params.set("imdb", imdb);
    else if (tmdb) params.set("tmdb", tmdb);
    else if (tvdb) params.set("tvdb", tvdb);
    else if (mal) params.set("mal", mal);

    if ([...params.keys()].length > 0) {
      if (clientId?.trim()) params.set("client_id", clientId.trim());
      const res = await fetcher(`${SIMKL_API_BASE}/search/id?${params.toString()}`, {
        method: "GET",
        headers,
      }).catch(() => null);
      if (res?.ok) {
        const rows = (await res.json()) as SimklSearchItem[];
        const first = Array.isArray(rows) ? rows[0] : undefined;
        const sid = first?.ids?.simkl ?? first?.ids?.simkl_id;
        if (first && sid) {
          const mt =
            first.type === "movie" ? "movie" : first.type === "anime" ? "anime" : "show";
          return {
            trackerId: "simkl",
            remoteId: encodeSimklRemoteId(mt, sid),
            title: first.title ?? item.Name,
            year: first.year,
            matchedBy: "providerId",
          };
        }
      }
    }

    const query = resolveTrackerSearchQuery(item);
    if (!query) return null;
    const candidates = await this.searchCandidates(query, token, fetcher, clientId);
    const best = candidates[0];
    if (!best) return null;
    return {
      trackerId: "simkl",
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
    const headers = simklHeaders(token, clientId);
    const clientParam = clientId?.trim() ? `&client_id=${encodeURIComponent(clientId.trim())}` : "";
    const [moviesRes, tvRes] = await Promise.all([
      fetcher(`${SIMKL_API_BASE}/search/movie?q=${encodeURIComponent(trimmed)}&limit=5${clientParam}`, {
        method: "GET",
        headers,
      }).catch(() => null),
      fetcher(`${SIMKL_API_BASE}/search/tv?q=${encodeURIComponent(trimmed)}&limit=5${clientParam}`, {
        method: "GET",
        headers,
      }).catch(() => null),
    ]);

    const out: TrackerSearchCandidate[] = [];
    const pushRows = (rows: SimklSearchItem[], mediaType: "movie" | "show") => {
      for (const row of rows) {
        const sid = row.ids?.simkl ?? row.ids?.simkl_id;
        if (!sid) continue;
        out.push({
          remoteId: encodeSimklRemoteId(mediaType, sid),
          title: row.title ?? `#${sid}`,
          year: row.year,
          mediaType,
        });
      }
    };
    if (moviesRes?.ok) {
      const rows = (await moviesRes.json()) as SimklSearchItem[];
      if (Array.isArray(rows)) pushRows(rows, "movie");
    }
    if (tvRes?.ok) {
      const rows = (await tvRes.json()) as SimklSearchItem[];
      if (Array.isArray(rows)) pushRows(rows, "show");
    }
    return out;
  },

  async pullStatus(
    remoteId: string,
    token: string,
    fetcher: FetchLike = fetch,
    clientId?: string,
  ): Promise<TrackerEntryStatus | null> {
    const parsed = parseSimklRemoteId(remoteId);
    if (!parsed) return null;
    const res = await fetcher(`${SIMKL_API_BASE}/sync/all-items`, {
      method: "GET",
      headers: simklHeaders(token, clientId),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      movies?: Array<{ status?: string; movie?: { title?: string; ids?: SimklIds } }>;
      shows?: Array<{ status?: string; watched_episodes_count?: number; total_episodes_count?: number; show?: { title?: string; ids?: SimklIds } }>;
      anime?: Array<{ status?: string; watched_episodes_count?: number; total_episodes_count?: number; show?: { title?: string; ids?: SimklIds } }>;
    };

    if (parsed.mediaType === "movie") {
      const hit = (data.movies ?? []).find(
        (m) => (m.movie?.ids?.simkl ?? m.movie?.ids?.simkl_id) === parsed.simklId,
      );
      return {
        trackerId: "simkl",
        remoteId,
        title: hit?.movie?.title,
        status: hit?.status === "completed" ? "completed" : "planning",
        progress: hit?.status === "completed" ? 1 : 0,
        totalEpisodes: 1,
        score: 0,
      };
    }

    const list = parsed.mediaType === "anime" ? (data.anime ?? []) : (data.shows ?? []);
    const hit = list.find((s) => (s.show?.ids?.simkl ?? s.show?.ids?.simkl_id) === parsed.simklId);
    return {
      trackerId: "simkl",
      remoteId,
      title: hit?.show?.title,
      status:
        hit?.status === "completed"
          ? "completed"
          : hit?.status === "watching"
            ? "watching"
            : hit?.status === "hold"
              ? "paused"
              : hit?.status === "dropped"
                ? "dropped"
                : "planning",
      progress: hit?.watched_episodes_count ?? 0,
      totalEpisodes: hit?.total_episodes_count,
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
    const parsed = parseSimklRemoteId(remoteId);
    if (!parsed) {
      throw new Error(t("tracker.errorEmpty"));
    }
    const headers = simklHeaders(token, clientId);
    const body =
      parsed.mediaType === "movie"
        ? { movies: [{ ids: { simkl: parsed.simklId } }] }
        : { shows: [{ ids: { simkl: parsed.simklId } }] };
    const res = await fetcher(`${SIMKL_API_BASE}/sync/history`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorRequest", { status: res.status }));
    }
    return {
      trackerId: "simkl",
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
    const ids = buildSimklIdsFromWork(payload.item, payload.remoteId);
    if (Object.keys(ids).length === 0) return false;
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

    const res = await fetcher(`${SIMKL_API_BASE}/scrobble/${event}`, {
      method: "POST",
      headers: simklHeaders(token, config.clientId),
      body: JSON.stringify(body),
    });
    return res.ok;
  },

  async pullWatchedHistory(
    config: TrackerAccountConfig,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerWatchedRecord[]> {
    const res = await fetcher(`${SIMKL_API_BASE}/sync/all-items`, {
      method: "GET",
      headers: simklHeaders(token, config.clientId),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      movies?: Array<{ status?: string; movie?: { ids?: SimklIds } }>;
      shows?: Array<{ status?: string; show?: { ids?: SimklIds } }>;
    };
    const out: TrackerWatchedRecord[] = [];
    for (const m of data.movies ?? []) {
      const sid = m.movie?.ids?.simkl ?? m.movie?.ids?.simkl_id;
      if (!sid) continue;
      out.push({
        mediaType: "movie",
        remoteId: encodeSimklRemoteId("movie", sid),
        imdbId: m.movie?.ids?.imdb,
        tmdbId: m.movie?.ids?.tmdb,
        completed: m.status === "completed",
      });
    }
    for (const s of data.shows ?? []) {
      const sid = s.show?.ids?.simkl ?? s.show?.ids?.simkl_id;
      if (!sid) continue;
      out.push({
        mediaType: "show",
        remoteId: encodeSimklRemoteId("show", sid),
        imdbId: s.show?.ids?.imdb,
        tmdbId: s.show?.ids?.tmdb,
        tvdbId: s.show?.ids?.tvdb,
        completed: s.status === "completed",
      });
    }
    return out;
  },
};
