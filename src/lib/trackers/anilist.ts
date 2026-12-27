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
  type TrackerSearchCandidate,
  type TrackerTokenBundle,
  type TrackerWatchStatus,
} from "./types";

const ANILIST_GRAPHQL_URL = "https://graphql.anilist.co";
const ANILIST_AUTH_URL = "https://anilist.co/api/v2/oauth/authorize";
const ANILIST_TOKEN_URL = "https://anilist.co/api/v2/oauth/token";

function toAniListStatus(status: TrackerWatchStatus): string {
  switch (status) {
    case "planning":
      return "PLANNING";
    case "watching":
      return "CURRENT";
    case "completed":
      return "COMPLETED";
    case "paused":
      return "PAUSED";
    case "dropped":
      return "DROPPED";
  }
}

function fromAniListStatus(raw?: string | null): TrackerWatchStatus {
  switch (raw) {
    case "PLANNING":
      return "planning";
    case "CURRENT":
    case "REPEATING":
      return "watching";
    case "COMPLETED":
      return "completed";
    case "PAUSED":
      return "paused";
    case "DROPPED":
      return "dropped";
    default:
      return "planning";
  }
}

interface AniListMediaNode {
  id: number;
  title?: { native?: string; romaji?: string; english?: string };
  seasonYear?: number;
  episodes?: number;
  format?: string;
  mediaListEntry?: {
    status?: string;
    progress?: number;
    score?: number;
    updatedAt?: number;
  } | null;
}

async function anilistQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  token: string,
  fetcher: FetchLike = fetch,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  const res = await fetcher(ANILIST_GRAPHQL_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new Error(t("tracker.errorRequest", { status: res.status }));
  }
  const payload = (await res.json()) as { data?: T; errors?: Array<{ message?: string }> };
  if (payload.errors && payload.errors.length > 0) {
    throw new Error(payload.errors[0]?.message || t("tracker.errorGraphql"));
  }
  if (!payload.data) {
    throw new Error(t("tracker.errorEmpty"));
  }
  return payload.data;
}

function displayTitle(node: AniListMediaNode): string {
  return (
    node.title?.native?.trim() ||
    node.title?.romaji?.trim() ||
    node.title?.english?.trim() ||
    `#${node.id}`
  );
}

export const anilistTracker: MediaTracker = {
  id: "anilist",
  displayName: "AniList",
  defaultRedirectPort: 43821,

  buildAuthorizeUrl(config: TrackerAccountConfig, state: string): AuthorizeUrlResult {
    const port = config.redirectPort || 43821;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const params = new URLSearchParams({
      client_id: config.clientId.trim(),
      redirect_uri: redirectUri,
      response_type: "code",
      state,
    });
    return {
      url: `${ANILIST_AUTH_URL}?${params.toString()}`,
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
    const res = await fetcher(ANILIST_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: config.clientId.trim(),
        client_secret: config.clientSecret?.trim() || "",
        redirect_uri: redirectUri,
        code,
      }),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorExchange", { status: res.status }));
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error(t("tracker.errorNoToken"));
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
  ): Promise<TrackerMatchResult | null> {
    const directId = pickProviderId(item, ["AniList", "AniListId"]);
    if (directId && /^\d+$/.test(directId)) {
      const data = await anilistQuery<{ Media?: AniListMediaNode | null }>(
        `query ($id: Int) { Media(id: $id, type: ANIME) { id title { native romaji english } seasonYear episodes } }`,
        { id: Number(directId) },
        token,
        fetcher,
      );
      if (data.Media) {
        return {
          trackerId: "anilist",
          remoteId: String(data.Media.id),
          title: displayTitle(data.Media),
          year: data.Media.seasonYear,
          totalEpisodes: data.Media.episodes,
          matchedBy: "providerId",
        };
      }
    }

    const malId = pickProviderId(item, ["MyAnimeList", "Mal", "MAL"]);
    if (malId && /^\d+$/.test(malId)) {
      const data = await anilistQuery<{ Media?: AniListMediaNode | null }>(
        `query ($idMal: Int) { Media(idMal: $idMal, type: ANIME) { id title { native romaji english } seasonYear episodes } }`,
        { idMal: Number(malId) },
        token,
        fetcher,
      );
      if (data.Media) {
        return {
          trackerId: "anilist",
          remoteId: String(data.Media.id),
          title: displayTitle(data.Media),
          year: data.Media.seasonYear,
          totalEpisodes: data.Media.episodes,
          matchedBy: "providerId",
        };
      }
    }

    const query = resolveTrackerSearchQuery(item);
    if (!query) return null;
    const candidates = await this.searchCandidates(query, token, fetcher);
    if (candidates.length === 0) return null;
    const byYear = item.ProductionYear
      ? candidates.find((c) => c.year === item.ProductionYear)
      : undefined;
    const picked = byYear ?? candidates[0]!;
    return {
      trackerId: "anilist",
      remoteId: picked.remoteId,
      title: picked.title,
      year: picked.year,
      totalEpisodes: picked.totalEpisodes,
      matchedBy: "search",
    };
  },

  async searchCandidates(
    query: string,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerSearchCandidate[]> {
    const clean = query.trim();
    if (!clean) return [];
    const data = await anilistQuery<{ Page?: { media?: AniListMediaNode[] } }>(
      `query ($search: String) {
        Page(page: 1, perPage: 8) {
          media(search: $search, type: ANIME) {
            id
            title { native romaji english }
            seasonYear
            episodes
            format
          }
        }
      }`,
      { search: clean },
      token,
      fetcher,
    );
    return (data.Page?.media ?? []).map((node) => ({
      remoteId: String(node.id),
      title: displayTitle(node),
      originalTitle: node.title?.romaji ?? node.title?.english,
      year: node.seasonYear,
      totalEpisodes: node.episodes,
      mediaType: node.format,
    }));
  },

  async pullStatus(
    remoteId: string,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus | null> {
    const mediaId = Number(remoteId);
    if (!Number.isFinite(mediaId) || mediaId <= 0) return null;
    const data = await anilistQuery<{ Media?: AniListMediaNode | null }>(
      `query ($id: Int) {
        Media(id: $id, type: ANIME) {
          id
          title { native romaji english }
          episodes
          mediaListEntry {
            status
            progress
            score(format: POINT_10_DECIMAL)
            updatedAt
          }
        }
      }`,
      { id: mediaId },
      token,
      fetcher,
    );
    const media = data.Media;
    if (!media) return null;
    const entry = media.mediaListEntry;
    return {
      trackerId: "anilist",
      remoteId: String(media.id),
      title: displayTitle(media),
      status: fromAniListStatus(entry?.status),
      progress: entry?.progress ?? 0,
      totalEpisodes: media.episodes,
      score: typeof entry?.score === "number" ? entry.score : 0,
      updatedAt: entry?.updatedAt ? entry.updatedAt * 1000 : undefined,
    };
  },

  async pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus> {
    const mediaId = Number(remoteId);
    const variables: Record<string, unknown> = { mediaId };
    if (update.status) variables.status = toAniListStatus(update.status);
    if (typeof update.progress === "number") variables.progress = Math.max(0, Math.floor(update.progress));
    if (typeof update.score === "number") {
      variables.score = Math.max(0, Math.min(10, Number(update.score.toFixed(1))));
    }

    const data = await anilistQuery<{
      SaveMediaListEntry?: {
        status?: string;
        progress?: number;
        score?: number;
        updatedAt?: number;
      };
    }>(
      `mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $score: Float) {
        SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, score: $score) {
          status
          progress
          score(format: POINT_10_DECIMAL)
          updatedAt
        }
      }`,
      variables,
      token,
      fetcher,
    );
    const saved = data.SaveMediaListEntry;
    return {
      trackerId: "anilist",
      remoteId: String(mediaId),
      status: fromAniListStatus(saved?.status ?? (update.status ? toAniListStatus(update.status) : "CURRENT")),
      progress: saved?.progress ?? update.progress ?? 0,
      score: typeof saved?.score === "number" ? saved.score : (update.score ?? 0),
      updatedAt: saved?.updatedAt ? saved.updatedAt * 1000 : Date.now(),
    };
  },
};
