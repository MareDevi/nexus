import { appInfo } from "nsh";
import { t } from "nsh/i18n";
import { platformName } from "../platform";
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

const BANGUMI_API_BASE = "https://api.bgm.tv/v0";
const BANGUMI_AUTH_URL = "https://bgm.tv/oauth/authorize";
const BANGUMI_TOKEN_URL = "https://bgm.tv/oauth/access_token";
const FALLBACK_CLIENT_VERSION = "1.0.0";

function bangumiUserAgent(): string {
  const version = appInfo().version?.trim().replace(/[\r\n]/g, "") || FALLBACK_CLIENT_VERSION;
  return `Nexus/${version} (${platformName} Emby Client)`;
}

function toBangumiCollectionType(status: TrackerWatchStatus): number {
  switch (status) {
    case "planning":
      return 1;
    case "completed":
      return 2;
    case "watching":
      return 3;
    case "paused":
      return 4;
    case "dropped":
      return 5;
  }
}

function fromBangumiCollectionType(type?: number): TrackerWatchStatus {
  switch (type) {
    case 1:
      return "planning";
    case 2:
      return "completed";
    case 3:
      return "watching";
    case 4:
      return "paused";
    case 5:
      return "dropped";
    default:
      return "planning";
  }
}

function bgmHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": bangumiUserAgent(),
  };
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

interface BangumiSubject {
  id: number;
  name?: string;
  name_cn?: string;
  date?: string;
  eps?: number;
  total_episodes?: number;
}

export const bangumiTracker: MediaTracker = {
  id: "bangumi",
  displayName: "Bangumi",
  defaultRedirectPort: 43822,

  buildAuthorizeUrl(config: TrackerAccountConfig, state: string): AuthorizeUrlResult {
    const port = config.redirectPort || 43822;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const params = new URLSearchParams({
      client_id: config.clientId.trim(),
      redirect_uri: redirectUri,
      response_type: "code",
      state,
    });
    return {
      url: `${BANGUMI_AUTH_URL}?${params.toString()}`,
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
    const res = await fetcher(BANGUMI_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": bangumiUserAgent(),
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        client_id: config.clientId.trim(),
        client_secret: config.clientSecret?.trim() || "",
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorBgmExchange", { status: res.status }));
    }
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error(t("tracker.errorBgmNoToken"));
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
    const directId = pickProviderId(item, ["Bangumi", "BangumiId", "Bgm"]);
    if (directId && /^\d+$/.test(directId)) {
      const res = await fetcher(`${BANGUMI_API_BASE}/subjects/${directId}`, {
        method: "GET",
        headers: bgmHeaders(token),
      });
      if (res.ok) {
        const subject = (await res.json()) as BangumiSubject;
        const year = subject.date ? Number(subject.date.slice(0, 4)) : undefined;
        return {
          trackerId: "bangumi",
          remoteId: String(subject.id),
          title: subject.name_cn?.trim() || subject.name?.trim() || `#${subject.id}`,
          year: Number.isFinite(year) ? year : undefined,
          totalEpisodes: subject.total_episodes ?? subject.eps,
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
      trackerId: "bangumi",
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
    const res = await fetcher(`${BANGUMI_API_BASE}/search/subjects?limit=8`, {
      method: "POST",
      headers: bgmHeaders(token),
      body: JSON.stringify({
        keyword: clean,
        filter: { type: [2, 6] },
      }),
    });
    if (!res.ok) {
      throw new Error(t("tracker.errorBgmSearch", { status: res.status }));
    }
    const payload = (await res.json()) as { data?: BangumiSubject[] };
    return (payload.data ?? []).map((subj) => {
      const year = subj.date ? Number(subj.date.slice(0, 4)) : undefined;
      return {
        remoteId: String(subj.id),
        title: subj.name_cn?.trim() || subj.name?.trim() || `#${subj.id}`,
        originalTitle: subj.name?.trim(),
        year: Number.isFinite(year) ? year : undefined,
        totalEpisodes: subj.total_episodes ?? subj.eps,
      };
    });
  },

  async pullStatus(
    remoteId: string,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus | null> {
    const res = await fetcher(
      `${BANGUMI_API_BASE}/users/-/collections/${encodeURIComponent(remoteId)}`,
      {
        method: "GET",
        headers: bgmHeaders(token),
      },
    );
    if (res.status === 404) {
      return {
        trackerId: "bangumi",
        remoteId,
        status: "planning",
        progress: 0,
        score: 0,
      };
    }
    if (!res.ok) {
      throw new Error(t("tracker.errorBgmStatus", { status: res.status }));
    }
    const data = (await res.json()) as {
      type?: number;
      ep_status?: number;
      rate?: number;
      subject?: BangumiSubject;
      updated_at?: string;
    };
    return {
      trackerId: "bangumi",
      remoteId,
      title: data.subject?.name_cn?.trim() || data.subject?.name?.trim(),
      status: fromBangumiCollectionType(data.type),
      progress: typeof data.ep_status === "number" ? data.ep_status : 0,
      totalEpisodes: data.subject?.total_episodes ?? data.subject?.eps,
      score: typeof data.rate === "number" ? data.rate : 0,
      updatedAt: data.updated_at ? Date.parse(data.updated_at) : undefined,
    };
  },

  async pushProgress(
    remoteId: string,
    update: TrackerProgressUpdate,
    token: string,
    fetcher: FetchLike = fetch,
  ): Promise<TrackerEntryStatus> {
    const body: Record<string, unknown> = {};
    if (update.status) body.type = toBangumiCollectionType(update.status);
    if (typeof update.score === "number") {
      body.rate = Math.max(0, Math.min(10, Math.round(update.score)));
    }
    if (typeof update.progress === "number") {
      body.ep_status = Math.max(0, Math.floor(update.progress));
    }

    const res = await fetcher(
      `${BANGUMI_API_BASE}/users/-/collections/${encodeURIComponent(remoteId)}`,
      {
        method: "POST",
        headers: bgmHeaders(token),
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      throw new Error(t("tracker.errorBgmPush", { status: res.status }));
    }
    return {
      trackerId: "bangumi",
      remoteId,
      status: update.status ?? "watching",
      progress: update.progress ?? 0,
      score: typeof update.score === "number" ? Math.round(update.score) : 0,
      updatedAt: Date.now(),
    };
  },
};
