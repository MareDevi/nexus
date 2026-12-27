import { t } from "nsh/i18n";
import type { FetchLike } from "../http";
import type { WorkMetadata } from "../../sources/catalog";
import { createPkceVerifier } from "./pkce";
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

const MAL_API_BASE = "https://api.myanimelist.net/v2";
const MAL_AUTH_URL = "https://myanimelist.net/v1/oauth2/authorize";
const MAL_TOKEN_URL = "https://myanimelist.net/v1/oauth2/token";

function toMalStatus(status: TrackerWatchStatus): string {
  switch (status) {
    case "planning":
      return "plan_to_watch";
    case "watching":
      return "watching";
    case "completed":
      return "completed";
    case "paused":
      return "on_hold";
    case "dropped":
      return "dropped";
  }
}

function fromMalStatus(raw?: string): TrackerWatchStatus {
  switch (raw) {
    case "plan_to_watch":
      return "planning";
    case "watching":
      return "watching";
    case "completed":
      return "completed";
    case "on_hold":
      return "paused";
    case "dropped":
      return "dropped";
    default:
      return "planning";
  }
}

function malHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json",
    Authorization: `Bearer ${token.trim()}`,
  };
}

interface MalAnimeNode {
  id: number;
  title?: string;
  start_date?: string;
  num_episodes?: number;
  media_type?: string;
  my_list_status?: {
    status?: string;
    num_episodes_watched?: number;
    score?: number;
    updated_at?: string;
  };
}

export const malTracker: MediaTracker = {
  id: "mal",
  displayName: "MyAnimeList",
  defaultRedirectPort: 43823,

  buildAuthorizeUrl(
    config: TrackerAccountConfig,
    state: string,
    codeVerifier?: string,
  ): AuthorizeUrlResult {
    const port = config.redirectPort || 43823;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const verifier = codeVerifier?.trim() || createPkceVerifier(64);
    const params = new URLSearchParams({
      response_type: "code",
      client_id: config.clientId.trim(),
      redirect_uri: redirectUri,
      state,
      code_challenge: verifier,
      code_challenge_method: "plain",
    });
    return {
      url: `${MAL_AUTH_URL}?${params.toString()}`,
      redirectUri,
      state,
      codeVerifier: verifier,
    };
  },

  async exchangeCode(
    config: TrackerAccountConfig,
    code: string,
    redirectUri: string,
    codeVerifier?: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerTokenBundle> {
    const form = new URLSearchParams({
      client_id: config.clientId.trim(),
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier ?? "",
    });
    if (config.clientSecret?.trim()) {
      form.set("client_secret", config.clientSecret.trim());
    }

    const res = await fetcher(MAL_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorMalExchange", { status: res.status }));
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error(t("tracker.errorMalNoToken"));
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
    const directId = pickProviderId(item, ["MyAnimeList", "Mal", "MAL", "MalId"]);
    if (directId && /^\d+$/.test(directId)) {
      const res = await fetcher(
        `${MAL_API_BASE}/anime/${directId}?fields=id,title,start_date,num_episodes`,
        { method: "GET", headers: malHeaders(token) },
      );
      if (res.ok) {
        const node = (await res.json()) as MalAnimeNode;
        const year = node.start_date ? Number(node.start_date.slice(0, 4)) : undefined;
        return {
          trackerId: "mal",
          remoteId: String(node.id),
          title: node.title?.trim() || `#${node.id}`,
          year: Number.isFinite(year) ? year : undefined,
          totalEpisodes: node.num_episodes,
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
      trackerId: "mal",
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
    const params = new URLSearchParams({
      q: clean,
      limit: "8",
      fields: "id,title,start_date,num_episodes,media_type",
    });
    const res = await fetcher(`${MAL_API_BASE}/anime?${params.toString()}`, {
      method: "GET",
      headers: malHeaders(token),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorMalSearch", { status: res.status }));
    }
    const payload = (await res.json()) as { data?: Array<{ node: MalAnimeNode }> };
    return (payload.data ?? []).map(({ node }) => {
      const year = node.start_date ? Number(node.start_date.slice(0, 4)) : undefined;
      return {
        remoteId: String(node.id),
        title: node.title?.trim() || `#${node.id}`,
        year: Number.isFinite(year) ? year : undefined,
        totalEpisodes: node.num_episodes,
        mediaType: node.media_type,
      };
    });
  },

  async pullStatus(
    remoteId: string,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus | null> {
    const res = await fetcher(
      `${MAL_API_BASE}/anime/${encodeURIComponent(remoteId)}?fields=id,title,num_episodes,my_list_status`,
      { method: "GET", headers: malHeaders(token) },
    );
    if (!res.ok) {
      throw new Error(t("tracker.errorMalStatus", { status: res.status }));
    }
    const node = (await res.json()) as MalAnimeNode;
    const st = node.my_list_status;
    return {
      trackerId: "mal",
      remoteId: String(node.id),
      title: node.title?.trim(),
      status: fromMalStatus(st?.status),
      progress: st?.num_episodes_watched ?? 0,
      totalEpisodes: node.num_episodes,
      score: typeof st?.score === "number" ? st.score : 0,
      updatedAt: st?.updated_at ? Date.parse(st.updated_at) : undefined,
    };
  },

  async pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus> {
    const form = new URLSearchParams();
    if (update.status) form.set("status", toMalStatus(update.status));
    if (typeof update.progress === "number") {
      form.set("num_watched_episodes", String(Math.max(0, Math.floor(update.progress))));
    }
    if (typeof update.score === "number") {
      form.set("score", String(Math.max(0, Math.min(10, Math.round(update.score)))));
    }

    const res = await fetcher(
      `${MAL_API_BASE}/anime/${encodeURIComponent(remoteId)}/my_list_status`,
      {
        method: "PUT",
        headers: {
          ...malHeaders(token),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      },
    );
    if (!res.ok) {
      throw new Error(t("tracker.errorMalPush", { status: res.status }));
    }
    const saved = (await res.json()) as {
      status?: string;
      num_episodes_watched?: number;
      score?: number;
      updated_at?: string;
    };
    return {
      trackerId: "mal",
      remoteId,
      status: fromMalStatus(saved.status ?? (update.status ? toMalStatus(update.status) : "watching")),
      progress: saved.num_episodes_watched ?? update.progress ?? 0,
      score: typeof saved.score === "number" ? saved.score : (update.score ?? 0),
      updatedAt: saved.updated_at ? Date.parse(saved.updated_at) : Date.now(),
    };
  },
};
