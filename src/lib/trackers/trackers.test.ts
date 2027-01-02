import { appInfo } from "nsh";
import { expect, test } from "nsh/test";
import { SecretStore, StateStore } from "nexus-native";
import type { FetchLike } from "../emby/client";
import type { EmbyMediaItem } from "../emby/media";
import { persistActiveSourceRef, saveMediaServer } from "../config";
import { anilistTracker } from "./anilist";
import { bangumiTracker } from "./bangumi";
import { malTracker } from "./mal";
import { simklTracker } from "./simkl";
import { traktTracker } from "./trakt";
import { createOAuthState, createPkceVerifier } from "./pkce";
import {
  authorizeTrackerWithBrowser,
  bindTrackerRemoteId,
  disconnectTracker,
  flushTrackerRetryQueue,
  getTrackerClientSecret,
  getTrackerRedirectUri,
  hydrateTrackerPreferences,
  hydrateTrackerSourceState,
  resetTrackerStoreDepsForTest,
  resolveItemTrackerRemoteId,
  saveTrackerClientSecret,
  saveTrackerTokens,
  scrobblePlaybackEvent,
  setTrackerAutoSync,
  setTrackerStoreDepsForTest,
  setTrackerSyncThreshold,
  syncPlaybackProgressToTrackers,
  trackerBindings,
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

  const calls: Array<{ url: string; method: string; headers?: Record<string, string>; body?: string }> = [];
  const fakeFetch: FetchLike = async (url, init) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? undefined) as Record<string, string> | undefined;
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: u, method, headers, body });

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
  const expectedVersion = appInfo().version?.trim().replace(/[\r\n]/g, "") || "1.0.0";
  const bgmCall = calls.find((c) => c.url.startsWith("https://api.bgm.tv/"));
  expect(bgmCall?.headers?.["User-Agent"]).toContain(`Nexus/${expectedVersion} `);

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

test("Trakt and Simkl adapters build OAuth URLs, match via ProviderIds, and scrobble movies and episodes", async () => {
  const traktAuth = traktTracker.buildAuthorizeUrl(
    { id: "trakt", enabled: true, clientId: "trakt-cid", redirectPort: 43824 },
    "st-1",
  );
  expect(traktAuth.url).toContain("https://trakt.tv/oauth/authorize");
  expect(traktAuth.redirectUri).toBe("http://127.0.0.1:43824/callback");

  const simklAuth = simklTracker.buildAuthorizeUrl(
    { id: "simkl", enabled: true, clientId: "simkl-cid", redirectPort: 43825 },
    "st-2",
  );
  expect(simklAuth.url).toContain("https://simkl.com/oauth/authorize");
  expect(simklAuth.redirectUri).toBe("http://127.0.0.1:43825/callback");

  const calls: Array<{ url: string; body?: string; headers?: Record<string, string> }> = [];
  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined, headers });
    if (url.includes("api.trakt.tv/search/imdb/tt1160419")) {
      return jsonResponse([{ type: "movie", movie: { title: "Dune", year: 2021, ids: { trakt: 991 } } }]);
    }
    if (url.includes("api.simkl.com/search/id")) {
      return jsonResponse([{ type: "movie", title: "Dune", year: 2021, ids: { simkl: 882 } }]);
    }
    if (url.includes("/scrobble/")) {
      return jsonResponse({ action: "start" }, 201);
    }
    return jsonResponse({}, 404);
  };

  const movie: EmbyMediaItem = {
    Id: "mov-1",
    Name: "Dune",
    Type: "Movie",
    ProductionYear: 2021,
    ProviderIds: { Imdb: "tt1160419", Tmdb: "438631" },
  };
  const episode: EmbyMediaItem = {
    Id: "ep-3",
    Name: "Episode 3",
    Type: "Episode",
    SeriesId: "ser-1",
    SeriesName: "Shogun",
    ParentIndexNumber: 1,
    IndexNumber: 3,
    ProviderIds: { Tmdb: "126308" },
  };

  const traktMatch = await traktTracker.matchItem(movie, "tok-t", mockFetch, "trakt-cid");
  expect(traktMatch?.remoteId).toBe("movie:991");
  expect(traktMatch?.matchedBy).toBe("providerId");

  const simklMatch = await simklTracker.matchItem(movie, "tok-s", mockFetch, "simkl-cid");
  expect(simklMatch?.remoteId).toBe("movie:882");
  expect(simklMatch?.matchedBy).toBe("providerId");

  const prevTrakt = SecretStore.getSecret("tracker:trakt:access");
  const prevSimkl = SecretStore.getSecret("tracker:simkl:access");
  try {
    hydrateTrackerPreferences(null);
    setTrackerAutoSync(true);
    updateTrackerAccountConfig("trakt", { clientId: "trakt-cid", enabled: true });
    updateTrackerAccountConfig("simkl", { clientId: "simkl-cid", enabled: true });
    saveTrackerTokens("trakt", { accessToken: "tok-t" });
    saveTrackerTokens("simkl", { accessToken: "tok-s" });

    const sent = await scrobblePlaybackEvent("start", episode, 24.5, { fetcher: mockFetch });
    expect(sent.sort()).toEqual(["simkl", "trakt"]);

    const traktCall = calls.find((c) => c.url === "https://api.trakt.tv/scrobble/start");
    expect(traktCall?.headers?.["trakt-api-key"]).toBe("trakt-cid");
    expect(traktCall?.body).toContain(`"season":1`);
    expect(traktCall?.body).toContain(`"number":3`);

    const simklCall = calls.find((c) => c.url === "https://api.simkl.com/scrobble/start");
    expect(simklCall?.headers?.["simkl-api-key"]).toBe("simkl-cid");
    expect(simklCall?.body).toContain(`"progress":24.5`);
  } finally {
    if (prevTrakt) SecretStore.setSecret("tracker:trakt:access", prevTrakt);
    else SecretStore.deleteSecret("tracker:trakt:access");
    if (prevSimkl) SecretStore.setSecret("tracker:simkl:access", prevSimkl);
    else SecretStore.deleteSecret("tracker:simkl:access");
    hydrateTrackerPreferences(null);
  }
});

test("tracker progress and scrobble stay scoped to explicit source identity and never fall back to active source", async () => {
  const now = Date.now();
  const srvA = `tracker-src-a-${now}`;
  const srvB = `tracker-src-b-${now}`;
  const userA = `u-track-a-${crypto.randomUUID()}`;
  const userB = `u-track-b-${crypto.randomUUID()}`;
  const identityA = { sourceId: srvA, userId: userA };
  const identityB = { sourceId: srvB, userId: userB };
  const prevBgm = SecretStore.getSecret("tracker:bangumi:access");
  const prevTrakt = SecretStore.getSecret("tracker:trakt:access");
  resetTrackerStoreDepsForTest();

  try {
    hydrateTrackerPreferences({
      autoSyncEnabled: true,
      autoSyncThresholdPercent: 85,
      bindings: {},
      retryQueue: [],
    });
    setTrackerAutoSync(true);
    setTrackerSyncThreshold(85);
    updateTrackerAccountConfig("bangumi", { enabled: true });
    updateTrackerAccountConfig("trakt", { enabled: false, clientId: "trakt-cid" });
    saveTrackerTokens("bangumi", { accessToken: "{{SECRET_q4k9m2xw}}" });
    saveTrackerTokens("trakt", { accessToken: "{{SECRET_h7n3v8pt}}" });

    expect(
      saveMediaServer({
        id: srvA,
        externalId: `ext-${srvA}`,
        kind: "emby",
        name: "Tracker A",
        url: "https://tracker-a.example.com",
        userId: userA,
        username: "alice",
        credentialId: crypto.randomUUID(),
      }),
    ).toBe(true);
    expect(
      saveMediaServer({
        id: srvB,
        externalId: `ext-${srvB}`,
        kind: "emby",
        name: "Tracker B",
        url: "https://tracker-b.example.com",
        userId: userB,
        username: "bob",
        credentialId: crypto.randomUUID(),
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srvA })).toBe(true);

    // Bind the same local item id on both sources to different remote works.
    expect(bindTrackerRemoteId("shared-movie", "bangumi", "400602", identityA)).toBe(true);
    expect(bindTrackerRemoteId("shared-movie", "bangumi", "500602", identityB)).toBe(true);
    expect(bindTrackerRemoteId("shared-movie", "trakt", "movie:991", identityA)).toBe(true);
    expect(bindTrackerRemoteId("shared-movie", "trakt", "movie:992", identityB)).toBe(true);

    const itemB: EmbyMediaItem = { Id: "shared-movie", Name: "Movie B", Type: "Movie" };
    const itemA: EmbyMediaItem = { Id: "shared-movie", Name: "Movie A", Type: "Movie" };
    expect(resolveItemTrackerRemoteId(itemB, "bangumi", identityB)).toBe("500602");
    expect(resolveItemTrackerRemoteId(itemA, "bangumi", identityA)).toBe("400602");
    // Legacy call without explicit identity still resolves active source A.
    expect(resolveItemTrackerRemoteId(itemA, "bangumi")).toBe("400602");

    const syncUrls: string[] = [];
    const okFetch: FetchLike = async (url) => {
      syncUrls.push(String(url));
      return new Response(null, { status: 204 });
    };
    const syncB = await syncPlaybackProgressToTrackers(itemB, 0.9, {
      fetcher: okFetch,
      silent: true,
      source: identityB,
    });
    expect(syncB.succeeded).toEqual(["bangumi"]);
    expect(syncB.queuedForRetry).toEqual([]);
    expect(syncUrls.length).toBe(1);
    expect(syncUrls[0]?.includes("/collections/500602")).toBe(true);
    expect(syncUrls.some((url) => url.includes("400602"))).toBe(false);

    // Failing sync for B must queue under B's storage, not active A's queue.
    const failingFetch: FetchLike = async (url) => {
      syncUrls.push(String(url));
      return new Response("down", { status: 503 });
    };
    const failedB = await syncPlaybackProgressToTrackers(itemB, 0.9, {
      fetcher: failingFetch,
      silent: true,
      source: identityB,
    });
    expect(failedB.queuedForRetry).toEqual(["bangumi"]);
    expect(trackerRetryQueue().length).toBe(0);
    const storedBRetries = JSON.parse(StateStore.listTrackerRetries(srvB)) as Array<{ remoteId: string }>;
    expect(storedBRetries.length).toBe(1);
    expect(storedBRetries[0]?.remoteId).toBe("500602");

    const flushUrls: string[] = [];
    const flushFetch: FetchLike = async (url) => {
      flushUrls.push(String(url));
      return new Response(null, { status: 204 });
    };
    const flushedB = await flushTrackerRetryQueue(flushFetch, identityB);
    expect(flushedB).toEqual({ succeeded: 1, remaining: 0 });
    expect(flushUrls[0]?.includes("/collections/500602")).toBe(true);
    expect(flushUrls.some((url) => url.includes("400602"))).toBe(false);

    // Identity mismatch skips instead of falling back to the active source.
    const mismatchSync = await syncPlaybackProgressToTrackers(itemB, 0.9, {
      fetcher: okFetch,
      silent: true,
      source: { sourceId: srvB, userId: userA },
    });
    expect(mismatchSync.status).toBe("source-mismatch");
    expect(mismatchSync.triggered).toBe(false);
    expect(mismatchSync.skipped).toContain("bangumi");

    // Scrobble uses B's binding only when given B's identity.
    updateTrackerAccountConfig("bangumi", { enabled: false });
    updateTrackerAccountConfig("trakt", { enabled: true, clientId: "trakt-cid" });
    const scrobbleCalls: Array<{ url: string; body?: string }> = [];
    const scrobbleFetch: FetchLike = async (url, init) => {
      scrobbleCalls.push({
        url: String(url),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return jsonResponse({ action: "pause" }, 201);
    };
    const sentB = await scrobblePlaybackEvent("pause", itemB, 42, {
      fetcher: scrobbleFetch,
      source: identityB,
    });
    expect(sentB).toEqual(["trakt"]);
    expect(scrobbleCalls.length).toBe(1);
    expect(scrobbleCalls[0]?.url).toContain("/scrobble/pause");
    expect(scrobbleCalls[0]?.body).toContain("992");
    expect(scrobbleCalls[0]?.body).not.toContain("991");

    scrobbleCalls.length = 0;
    const skippedScrobble = await scrobblePlaybackEvent("pause", itemB, 42, {
      fetcher: scrobbleFetch,
      source: { sourceId: srvB, userId: userA },
    });
    expect(skippedScrobble).toEqual([]);
    expect(scrobbleCalls.length).toBe(0);
  } finally {
    resetTrackerStoreDepsForTest();
    persistActiveSourceRef(null);
    hydrateTrackerSourceState(null);
    hydrateTrackerPreferences(null);
    StateStore.purgeSource(srvA);
    StateStore.purgeSource(srvB);
    if (prevBgm) SecretStore.setSecret("tracker:bangumi:access", prevBgm);
    else SecretStore.deleteSecret("tracker:bangumi:access");
    if (prevTrakt) SecretStore.setSecret("tracker:trakt:access", prevTrakt);
    else SecretStore.deleteSecret("tracker:trakt:access");
  }
});

test("bindTrackerRemoteId checks persistence before committing memory or clearing retry queue", () => {
  const now = Date.now();
  const srv = `tracker-bind-fail-${now}`;
  let failUpsert = false;
  let failDelete = false;
  let failReplace = false;
  hydrateTrackerPreferences({
    autoSyncEnabled: true,
    autoSyncThresholdPercent: 85,
    bindings: {},
    retryQueue: [],
  });
  setTrackerStoreDepsForTest({
    upsertBinding: (json) => (failUpsert ? false : StateStore.upsertTrackerBinding(json)),
    deleteBinding: (sourceId, itemId, trackerId) =>
      (failDelete ? false : StateStore.deleteTrackerBinding(sourceId, itemId, trackerId)),
    replaceRetries: (sourceId, jobsJson) =>
      (failReplace ? false : StateStore.replaceTrackerRetries(sourceId, jobsJson)),
  });

  try {
    expect(
      saveMediaServer({
        id: srv,
        externalId: `ext-${srv}`,
        kind: "emby",
        name: "Bind Server",
        url: "https://bind.example.com",
        userId: "u-bind",
        username: "binder",
        credentialId: crypto.randomUUID(),
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srv })).toBe(true);
    saveTrackerTokens("bangumi", { accessToken: "{{SECRET_j2m5w9zq}}" });

    expect(bindTrackerRemoteId("bind-item", "bangumi", "400602")).toBe(true);
    expect(trackerBindings()["bind-item"]?.bangumi).toBe("400602");
    trackerRetryQueue.set([
      {
        id: "job-1",
        trackerId: "bangumi",
        embyItemId: "bind-item",
        remoteId: "400602",
        title: "Bind Item",
        update: { status: "watching", progress: 1 },
        attempts: 1,
        createdAt: Date.now(),
      },
    ]);

    // New binding save failure keeps old binding and retry queue.
    failUpsert = true;
    expect(bindTrackerRemoteId("bind-item", "bangumi", "500602")).toBe(false);
    expect(trackerBindings()["bind-item"]?.bangumi).toBe("400602");
    expect(trackerRetryQueue().length).toBe(1);
    const storedAfterFail = JSON.parse(StateStore.listTrackerBindings(srv)) as Array<{ remoteId: string }>;
    expect(storedAfterFail[0]?.remoteId).toBe("400602");

    // Brand-new binding failure must not create an in-memory binding.
    expect(bindTrackerRemoteId("new-item", "bangumi", "600602")).toBe(false);
    expect(trackerBindings()["new-item"]).toBeUndefined();

    // Retry persistence failure rolls back the binding write.
    failUpsert = false;
    failReplace = true;
    expect(bindTrackerRemoteId("bind-item", "bangumi", "500602")).toBe(false);
    expect(trackerBindings()["bind-item"]?.bangumi).toBe("400602");
    expect(trackerRetryQueue().length).toBe(1);
    const storedAfterRollback = JSON.parse(StateStore.listTrackerBindings(srv)) as Array<{ remoteId: string }>;
    expect(storedAfterRollback[0]?.remoteId).toBe("400602");

    // Unbind failure keeps old binding.
    failReplace = false;
    failDelete = true;
    expect(bindTrackerRemoteId("bind-item", "bangumi", "")).toBe(false);
    expect(trackerBindings()["bind-item"]?.bangumi).toBe("400602");
    expect(trackerRetryQueue().length).toBe(1);

    // Successful unbind commits memory and removes matching retry job.
    failDelete = false;
    expect(bindTrackerRemoteId("bind-item", "bangumi", "")).toBe(true);
    expect(trackerBindings()["bind-item"]?.bangumi).toBeUndefined();
    expect(trackerRetryQueue().length).toBe(0);
    const afterUnbind = JSON.parse(StateStore.listTrackerBindings(srv)) as Array<{ remoteId: string }>;
    expect(afterUnbind.length).toBe(0);
  } finally {
    resetTrackerStoreDepsForTest();
    persistActiveSourceRef(null);
    hydrateTrackerSourceState(null);
    hydrateTrackerPreferences(null);
    StateStore.purgeSource(srv);
    SecretStore.deleteSecret("tracker:bangumi:access");
  }
});
