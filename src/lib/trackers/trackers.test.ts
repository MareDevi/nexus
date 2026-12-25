import { expect, test } from "nsh/test";
import { SecretStore } from "nexus-native";
import type { FetchLike } from "../emby/client";
import type { EmbyMediaItem } from "../emby/media";
import { anilistTracker } from "./anilist";
import { bangumiTracker } from "./bangumi";
import { malTracker } from "./mal";
import { createOAuthState, createPkceVerifier } from "./pkce";
import {
  authorizeTrackerWithBrowser,
  bindTrackerRemoteId,
  disconnectTracker,
  flushTrackerRetryQueue,
  getTrackerClientSecret,
  getTrackerRedirectUri,
  hydrateTrackerPreferences,
  saveTrackerClientSecret,
  saveTrackerTokens,
  setTrackerAutoSync,
  setTrackerSyncThreshold,
  syncPlaybackProgressToTrackers,
  trackerRetryQueue,
  updateTrackerAccountConfig,
} from "./store";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("PKCE verifier and OAuth authorize URLs follow AniList, Bangumi, and MAL specs", () => {
  const state = createOAuthState();
  const verifier = createPkceVerifier(64);
  expect(state.startsWith("nxs_")).toBe(true);
  expect(verifier.length).toBe(64);

  const al = anilistTracker.buildAuthorizeUrl(
    { id: "anilist", enabled: true, clientId: "al-123", redirectPort: 43821 },
    state,
  );
  expect(al.url).toContain("https://anilist.co/api/v2/oauth/authorize?");
  expect(al.url).toContain("client_id=al-123");
  expect(al.redirectUri).toBe("http://127.0.0.1:43821/callback");

  const bgm = bangumiTracker.buildAuthorizeUrl(
    { id: "bangumi", enabled: true, clientId: "bgm-456", redirectPort: 43822 },
    state,
  );
  expect(bgm.url).toContain("https://bgm.tv/oauth/authorize?");
  expect(bgm.url).toContain("client_id=bgm-456");

  const mal = malTracker.buildAuthorizeUrl(
    { id: "mal", enabled: true, clientId: "mal-789", redirectPort: 43823 },
    state,
    verifier,
  );
  expect(mal.url).toContain("https://myanimelist.net/v1/oauth2/authorize?");
  expect(mal.url).toContain(`code_challenge=${verifier}`);
  expect(mal.url).toContain("code_challenge_method=plain");
  expect(mal.codeVerifier).toBe(verifier);
});

test("AniList, Bangumi, and MAL adapters match via ProviderIds and push progress/score", async () => {
  const episodeItem: EmbyMediaItem = {
    Id: "ep-3",
    SeriesId: "series-frieren",
    SeriesName: "葬送的芙莉莲",
    Name: "杀人魔法",
    Type: "Episode",
    IndexNumber: 3,
    ProductionYear: 2023,
    ProviderIds: {
      AniList: "154587",
      Bangumi: "400602",
      MyAnimeList: "52991",
    },
  };

  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fakeFetch: FetchLike = async (url, init) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: u, method, body });

    if (u === "https://graphql.anilist.co") {
      if (body?.includes("SaveMediaListEntry")) {
        return jsonResponse({
          data: {
            SaveMediaListEntry: { status: "CURRENT", progress: 3, score: 9.0, updatedAt: 1700000000 },
          },
        });
      }
      return jsonResponse({
        data: {
          Media: {
            id: 154587,
            title: { native: "葬送のフリーレン", romaji: "Sousou no Frieren" },
            seasonYear: 2023,
            episodes: 28,
          },
        },
      });
    }

    if (u === "https://api.bgm.tv/v0/subjects/400602") {
      return jsonResponse({
        id: 400602,
        name: "葬送のフリーレン",
        name_cn: "葬送的芙莉莲",
        date: "2023-09-29",
        total_episodes: 28,
      });
    }
    if (u === "https://api.bgm.tv/v0/users/-/collections/400602" && method === "POST") {
      return new Response(null, { status: 204 });
    }

    if (u.startsWith("https://api.myanimelist.net/v2/anime/52991?fields=")) {
      return jsonResponse({
        id: 52991,
        title: "Sousou no Frieren",
        start_date: "2023-09-29",
        num_episodes: 28,
      });
    }
    if (u === "https://api.myanimelist.net/v2/anime/52991/my_list_status" && method === "PUT") {
      return jsonResponse({
        status: "watching",
        num_episodes_watched: 3,
        score: 9,
      });
    }
    return new Response("not found", { status: 404 });
  };

  const alMatch = await anilistTracker.matchItem(episodeItem, "tok-al", fakeFetch);
  expect(alMatch?.remoteId).toBe("154587");
  expect(alMatch?.matchedBy).toBe("providerId");
  const alSaved = await anilistTracker.pushProgress(
    "154587",
    { status: "watching", progress: 3, score: 9 },
    "tok-al",
    fakeFetch,
  );
  expect(alSaved.progress).toBe(3);
  expect(alSaved.score).toBe(9);

  const bgmMatch = await bangumiTracker.matchItem(episodeItem, "tok-bgm", fakeFetch);
  expect(bgmMatch?.remoteId).toBe("400602");
  expect(bgmMatch?.title).toBe("葬送的芙莉莲");
  const bgmSaved = await bangumiTracker.pushProgress(
    "400602",
    { status: "watching", progress: 3, score: 9 },
    "tok-bgm",
    fakeFetch,
  );
  expect(bgmSaved.status).toBe("watching");

  const malMatch = await malTracker.matchItem(episodeItem, "tok-mal", fakeFetch);
  expect(malMatch?.remoteId).toBe("52991");
  const malSaved = await malTracker.pushProgress(
    "52991",
    { status: "watching", progress: 3, score: 9 },
    "tok-mal",
    fakeFetch,
  );
  expect(malSaved.progress).toBe(3);
  expect(malSaved.score).toBe(9);
  expect(calls.length).toBe(6);
});

test("auto-sync triggers at >=85% threshold, enqueues failed syncs, and flushes retry queue", async () => {
  const prevBgm = SecretStore.getSecret("tracker:bangumi:access");
  const prevAl = SecretStore.getSecret("tracker:anilist:access");
  const prevMal = SecretStore.getSecret("tracker:mal:access");

  try {
    hydrateTrackerPreferences({
      autoSyncEnabled: true,
      autoSyncThresholdPercent: 85,
      bindings: {},
      retryQueue: [],
    });
    setTrackerAutoSync(true);
    setTrackerSyncThreshold(85);
    disconnectTracker("anilist");
    disconnectTracker("mal");
    saveTrackerTokens("bangumi", { accessToken: "test-bgm-token" });
    bindTrackerRemoteId("series-test-1", "bangumi", "400602");

    const ep: EmbyMediaItem = {
      Id: "ep-5",
      SeriesId: "series-test-1",
      SeriesName: "葬送的芙莉莲",
      Name: "死者的幻影",
      Type: "Episode",
      IndexNumber: 5,
    };

    // Below 85% -> does not trigger
    const below = await syncPlaybackProgressToTrackers(ep, 0.72, { silent: true });
    expect(below.triggered).toBe(false);

    // >=85% with network failure -> enqueues retry job
    const failingFetch: FetchLike = async () => new Response("server down", { status: 503 });
    const failed = await syncPlaybackProgressToTrackers(ep, 0.88, {
      fetcher: failingFetch,
      silent: true,
    });
    expect(failed.triggered).toBe(true);
    expect(failed.queuedForRetry).toEqual(["bangumi"]);
    expect(trackerRetryQueue().length).toBe(1);

    // Retry succeeds -> queue drains to 0
    const okFetch: FetchLike = async () => new Response(null, { status: 204 });
    const flushed = await flushTrackerRetryQueue(okFetch);
    expect(flushed).toEqual({ succeeded: 1, remaining: 0 });
    expect(trackerRetryQueue().length).toBe(0);
  } finally {
    if (prevBgm) SecretStore.setSecret("tracker:bangumi:access", prevBgm);
    else SecretStore.deleteSecret("tracker:bangumi:access");
    if (prevAl) SecretStore.setSecret("tracker:anilist:access", prevAl);
    else SecretStore.deleteSecret("tracker:anilist:access");
    if (prevMal) SecretStore.setSecret("tracker:mal:access", prevMal);
    else SecretStore.deleteSecret("tracker:mal:access");
    hydrateTrackerPreferences(null);
  }
});

test("AniList/Bangumi browser auth requires Client Secret and exposes exact redirect URI", async () => {
  const prevSecret = getTrackerClientSecret("anilist");
  try {
    hydrateTrackerPreferences(null);
    updateTrackerAccountConfig("anilist", { clientId: "61477", redirectPort: 43821 });
    saveTrackerClientSecret("anilist", "");

    expect(getTrackerRedirectUri("anilist")).toBe("http://127.0.0.1:43821/callback");
    const blocked = await authorizeTrackerWithBrowser("anilist");
    expect(blocked).toBe(false);

    saveTrackerClientSecret("anilist", "sec_test_123");
    expect(getTrackerClientSecret("anilist")).toBe("sec_test_123");
  } finally {
    saveTrackerClientSecret("anilist", prevSecret);
    hydrateTrackerPreferences(null);
  }
});
