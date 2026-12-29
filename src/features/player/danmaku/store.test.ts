import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import { setLogSinkForTest } from "../../../lib/logger";
import type { DanmakuTransport, NativeDanmakuEnvelope } from "./dandanplay";
import {
  bindAndLoadDanmakuEpisode,
  clearDanmakuContentCache,
  clearDanmakuSession,
  clearDanmakuSourceData,
  DANMAKU_PREFS_NS,
  danmakuComments,
  danmakuLoading,
  danmakuMatchedTitle,
  danmakuOffsetSec,
  danmakuPrefs,
  danmakuSearchLoading,
  danmakuSearchResults,
  danmakuSession,
  DEFAULT_COMMENT_TTL_MS,
  DEFAULT_DANMAKU_PREFS,
  getDanmakuItemOffset,
  getDanmakuManualBinding,
  hydrateDanmakuPreferences,
  loadDanmakuForWork,
  RECENT_EPISODE_TTL_MS,
  resetDanmakuBinding,
  retryDanmakuLoad,
  searchDanDanPlayForUi,
  setDanmakuItemOffset,
  updateDanmakuPrefs,
  type DanmakuWorkItem,
} from "./store";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function envelope(partial: Partial<NativeDanmakuEnvelope>): string {
  return JSON.stringify({
    ok: true,
    status: 200,
    kind: "ok",
    body: "{}",
    errorCode: null,
    message: null,
    ...partial,
  });
}

function matchOk(
  episodeId: number,
  animeTitle: string,
  episodeTitle: string,
  animeId = 100,
): string {
  return envelope({
    body: JSON.stringify({
      errorCode: 0,
      success: true,
      isMatched: true,
      matches: [{ episodeId, animeId, animeTitle, episodeTitle }],
    }),
  });
}

function commentsOk(texts: string[]): string {
  return envelope({
    body: JSON.stringify({
      count: texts.length,
      comments: texts.map((text, idx) => ({
        cid: idx + 1,
        p: `${idx + 1}.0,1,16777215,u${idx + 1}`,
        m: text,
      })),
    }),
  });
}

function makeTransport(overrides: Partial<DanmakuTransport> = {}): DanmakuTransport {
  return {
    matchEpisode: async () => envelope({ body: JSON.stringify({ isMatched: false, matches: [] }) }),
    searchEpisodes: async () => envelope({ body: JSON.stringify({ animes: [] }) }),
    fetchComments: async () => commentsOk([]),
    ...overrides,
  };
}

function createTestSource(prefix: string): string {
  const id = `test-danmaku-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  expect(StateStore.upsertSource(JSON.stringify({ id, kind: "emby", name: id, config: {} }))).toBe(true);
  return id;
}

function resetTestEnv(enabled = true): void {
  clearDanmakuSession();
  clearDanmakuContentCache();
  danmakuPrefs.set({ ...DEFAULT_DANMAKU_PREFS, enabled });
}

test("same itemId across two different sourceIds keeps bindings and offsets isolated", async () => {
  const sourceA = createTestSource("src-a");
  const sourceB = createTestSource("src-b");
  const sharedItemId = "ep-shared-01";
  const work: DanmakuWorkItem = {
    Id: sharedItemId,
    Name: "Episode 1",
    Type: "Episode",
    SeriesName: "Frieren",
    IndexNumber: 1,
  };

  resetTestEnv(true);
  try {
    const fetchedIds: number[] = [];
    const transport = makeTransport({
      fetchComments: async (episodeId) => {
        fetchedIds.push(episodeId);
        return commentsOk([`comment-for-${episodeId}`]);
      },
    });

    await bindAndLoadDanmakuEpisode(
      sourceA,
      sharedItemId,
      { episodeId: 1001, animeId: 10, animeTitle: "Source A Show", episodeTitle: "Ep 1" },
      { transport },
    );
    setDanmakuItemOffset(sourceA, sharedItemId, 3.5);

    await bindAndLoadDanmakuEpisode(
      sourceB,
      sharedItemId,
      { episodeId: 2002, animeId: 20, animeTitle: "Source B Show", episodeTitle: "Ep 1" },
      { transport },
    );
    setDanmakuItemOffset(sourceB, sharedItemId, -1.25);

    expect(getDanmakuManualBinding(sourceA, sharedItemId)?.episodeId).toBe(1001);
    expect(getDanmakuManualBinding(sourceB, sharedItemId)?.episodeId).toBe(2002);
    expect(getDanmakuItemOffset(sourceA, sharedItemId)).toBe(3.5);
    expect(getDanmakuItemOffset(sourceB, sharedItemId)).toBe(-1.25);

    // Loading under sourceA restores sourceA's binding & offset without touching sourceB.
    await loadDanmakuForWork(sourceA, work, 1440, { transport });
    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 1001,
      label: "Source A Show · Ep 1",
      count: 1,
      isManual: true,
    });
    expect(danmakuOffsetSec()).toBe(3.5);
    expect(danmakuComments()[0]?.text).toBe("comment-for-1001");

    // Clearing sourceA data leaves sourceB untouched.
    clearDanmakuSourceData(sourceA);
    expect(getDanmakuManualBinding(sourceA, sharedItemId)).toBeNull();
    expect(getDanmakuItemOffset(sourceA, sharedItemId)).toBe(0);
    expect(getDanmakuManualBinding(sourceB, sharedItemId)?.episodeId).toBe(2002);
    expect(getDanmakuItemOffset(sourceB, sharedItemId)).toBe(-1.25);
  } finally {
    StateStore.purgeSource(sourceA);
    StateStore.purgeSource(sourceB);
  }
});

test("A -> B -> A rapid episode switch ignores late responses from A(gen1) and B(gen2)", async () => {
  const sourceId = createTestSource("rapid-switch");
  const epA: DanmakuWorkItem = { Id: "ep-a", Name: "Ep A", Type: "Episode", SeriesName: "Show", IndexNumber: 1 };
  const epB: DanmakuWorkItem = { Id: "ep-b", Name: "Ep B", Type: "Episode", SeriesName: "Show", IndexNumber: 2 };

  resetTestEnv(true);
  try {
    const matchA1 = deferred<string>();
    const matchB = deferred<string>();
    const matchA2 = deferred<string>();
    let matchACalls = 0;

    const transport = makeTransport({
      matchEpisode: async (payloadJson) => {
        const payload = JSON.parse(payloadJson) as { fileName: string };
        if (payload.fileName.includes("Ep B")) return matchB.promise;
        matchACalls += 1;
        return matchACalls === 1 ? matchA1.promise : matchA2.promise;
      },
      fetchComments: async (episodeId) => commentsOk([`ep-${episodeId}-comment`]),
    });

    const pA1 = loadDanmakuForWork(sourceId, epA, 1440, { transport });
    const pB = loadDanmakuForWork(sourceId, epB, 1440, { transport });
    const pA2 = loadDanmakuForWork(sourceId, epA, 1440, { transport });

    // Resolve the newest A(gen3) first.
    matchA2.resolve(matchOk(3001, "Show", "Ep A (latest)"));
    await pA2;
    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 3001,
      label: "Show · Ep A (latest)",
      count: 1,
      isManual: false,
    });

    // Now resolve stale B(gen2) and stale A(gen1) with different episodeIds.
    matchB.resolve(matchOk(3002, "Show", "Ep B (stale)"));
    matchA1.resolve(matchOk(3999, "Show", "Ep A (stale)"));
    await Promise.all([pA1, pB]);

    // State must still reflect A(gen3), never corrupted by stale responses.
    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 3001,
      label: "Show · Ep A (latest)",
      count: 1,
      isManual: false,
    });
    expect(danmakuComments()[0]?.text).toBe("ep-3001-comment");
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("fuzzy match (isMatched=false even with 1 candidate) transitions to needs_confirmation and does not write binding cache", async () => {
  const sourceId = createTestSource("fuzzy");
  const work: DanmakuWorkItem = { Id: "ep-fuzzy", Name: "Ambiguous", Type: "Episode", SeriesName: "Show", IndexNumber: 1 };

  resetTestEnv(true);
  try {
    let matchCalls = 0;
    let commentCalls = 0;
    const transport = makeTransport({
      matchEpisode: async () => {
        matchCalls += 1;
        return envelope({
          body: JSON.stringify({
            errorCode: 0,
            success: true,
            isMatched: false,
            matches: [{ episodeId: 4101, animeId: 41, animeTitle: "Fuzzy Show", episodeTitle: "Ep 1" }],
          }),
        });
      },
      fetchComments: async () => {
        commentCalls += 1;
        return commentsOk(["should not fetch"]);
      },
    });

    const count = await loadDanmakuForWork(sourceId, work, 1440, { transport });
    expect(count).toBe(0);
    expect(commentCalls).toBe(0);
    expect(danmakuSession()).toEqual({
      status: "needs_confirmation",
      candidates: [{ episodeId: 4101, animeId: 41, animeTitle: "Fuzzy Show", episodeTitle: "Ep 1" }],
    });
    expect(getDanmakuManualBinding(sourceId, work.Id)).toBeNull();

    // Loading again must call match again because nothing was written to binding cache.
    await loadDanmakuForWork(sourceId, work, 1440, { transport });
    expect(matchCalls).toBe(2);
    expect(commentCalls).toBe(0);
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("manual rebind immediately clears old comments and download failure preserves binding for retry without re-matching", async () => {
  const sourceId = createTestSource("rebind");
  const work: DanmakuWorkItem = { Id: "ep-rebind", Name: "Ep 1", Type: "Episode", SeriesName: "Show", IndexNumber: 1 };

  resetTestEnv(true);
  try {
    let matchCalls = 0;
    let shouldFailDownload = false;
    const pendingSecondFetch = deferred<string>();
    let fetchCount = 0;

    const transport = makeTransport({
      matchEpisode: async () => {
        matchCalls += 1;
        return matchOk(5001, "Old Auto Show", "Ep 1");
      },
      fetchComments: async (episodeId) => {
        fetchCount += 1;
        if (episodeId === 5001) return commentsOk(["old-comment"]);
        if (fetchCount === 2) return pendingSecondFetch.promise;
        if (shouldFailDownload) {
          return envelope({ ok: false, status: 503, kind: "http_error", body: null, message: "Service down" });
        }
        return commentsOk(["new-manual-comment-1", "new-manual-comment-2"]);
      },
    });

    // Initial auto match succeeds with old comment.
    await loadDanmakuForWork(sourceId, work, 1440, { transport });
    expect(matchCalls).toBe(1);
    expect(danmakuComments().map((c) => c.text)).toEqual(["old-comment"]);

    // Manual rebind must IMMEDIATELY clear old comments while the new download is still pending.
    const rebindPromise = bindAndLoadDanmakuEpisode(
      sourceId,
      work.Id,
      { episodeId: 5002, animeId: 50, animeTitle: "Manual Show", episodeTitle: "Ep 1" },
      { transport },
    );
    expect(danmakuComments()).toEqual([]);
    expect(danmakuLoading()).toBe(true);
    expect(danmakuSession()).toEqual({ status: "loading", boundLabel: "Manual Show · Ep 1" });

    // Fail the manual rebind download.
    pendingSecondFetch.resolve(
      envelope({ ok: false, status: 0, kind: "network", body: null, message: "Offline" }),
    );
    await rebindPromise;

    expect(getDanmakuManualBinding(sourceId, work.Id)?.episodeId).toBe(5002);
    expect(danmakuSession()).toEqual({
      status: "error",
      kind: "network_error",
      message: "Offline",
      errorCode: undefined,
      boundEpisode: { episodeId: 5002, label: "Manual Show · Ep 1", isManual: true },
    });

    // Retry must NOT call matchEpisode again, and should download episode 5002.
    shouldFailDownload = false;
    const retriedCount = await retryDanmakuLoad(sourceId, work, 1440, { transport });
    expect(retriedCount).toBe(2);
    expect(matchCalls).toBe(1);
    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 5002,
      label: "Manual Show · Ep 1",
      count: 2,
      isManual: true,
    });
    expect(danmakuComments().map((c) => c.text)).toEqual([
      "new-manual-comment-1",
      "new-manual-comment-2",
    ]);

    // resetDanmakuBinding clears only this item's manual binding and re-runs auto match.
    await resetDanmakuBinding(sourceId, work.Id, work, 1440, { transport });
    expect(getDanmakuManualBinding(sourceId, work.Id)).toBeNull();
    expect(matchCalls).toBe(2);
    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 5001,
      label: "Old Auto Show · Ep 1",
      count: 1,
      isManual: false,
    });
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("disabled -> switch episode -> re-enable triggers 1 load; disabling while loading ends loading state", async () => {
  const sourceId = createTestSource("disabled");
  const ep1: DanmakuWorkItem = { Id: "ep-d1", Name: "Ep 1", Type: "Episode", SeriesName: "Show", IndexNumber: 1 };
  const ep2: DanmakuWorkItem = { Id: "ep-d2", Name: "Ep 2", Type: "Episode", SeriesName: "Show", IndexNumber: 2 };
  const prevSavedPrefs = StateStore.getSetting("global", DANMAKU_PREFS_NS);

  resetTestEnv(false);
  try {
    let matchCalls = 0;
    const pendingMatch = deferred<string>();
    let holdNextMatch = false;

    const transport = makeTransport({
      matchEpisode: async () => {
        matchCalls += 1;
        if (holdNextMatch) return pendingMatch.promise;
        return matchOk(6002, "Show", "Ep 2");
      },
      fetchComments: async () => commentsOk(["hello"]),
    });

    // While disabled, loading ep1 and switching to ep2 performs 0 network calls.
    await loadDanmakuForWork(sourceId, ep1, 1440, { transport });
    await loadDanmakuForWork(sourceId, ep2, 1440, { transport });
    expect(matchCalls).toBe(0);
    expect(danmakuSession()).toEqual({ status: "disabled" });

    // Re-enable and load ep2 -> triggers 1 load.
    updateDanmakuPrefs({ enabled: true });
    await loadDanmakuForWork(sourceId, ep2, 1440, { transport });
    expect(matchCalls).toBe(1);
    expect(danmakuSession().status).toBe("matched");

    // Start another load and disable mid-flight -> loading immediately ends and late response is ignored.
    holdNextMatch = true;
    const inflight = loadDanmakuForWork(sourceId, ep1, 1440, { transport });
    expect(danmakuLoading()).toBe(true);
    expect(danmakuSession().status).toBe("loading");

    updateDanmakuPrefs({ enabled: false });
    expect(danmakuLoading()).toBe(false);
    expect(danmakuSession()).toEqual({ status: "disabled" });
    expect(danmakuComments()).toEqual([]);

    pendingMatch.resolve(matchOk(6001, "Show", "Ep 1"));
    await inflight;
    expect(danmakuSession()).toEqual({ status: "disabled" });
    expect(danmakuLoading()).toBe(false);
  } finally {
    if (prevSavedPrefs) {
      StateStore.setSetting("global", DANMAKU_PREFS_NS, prevSavedPrefs);
    } else {
      StateStore.deleteSetting("global", DANMAKU_PREFS_NS);
    }
    StateStore.purgeSource(sourceId);
  }
});

test("content cache hits on replay, respects 30m TTL for PremiereDate <= 14d vs 2h default, and never caches failures", async () => {
  const sourceId = createTestSource("cache-ttl");
  let clock = Date.parse("2026-05-15T12:00:00Z");
  const now = () => clock;

  const recentWork: DanmakuWorkItem = {
    Id: "ep-recent",
    Name: "New Ep",
    Type: "Episode",
    SeriesName: "Airing Anime",
    IndexNumber: 5,
    PremiereDate: "2026-05-10T00:00:00Z", // 5 days old (<= 14d -> 30m TTL)
  };
  const oldWork: DanmakuWorkItem = {
    Id: "ep-old",
    Name: "Old Ep",
    Type: "Episode",
    SeriesName: "Classic Anime",
    IndexNumber: 1,
    PremiereDate: "2020-01-01T00:00:00Z", // > 14d -> 2h TTL
  };
  const failWork: DanmakuWorkItem = {
    Id: "ep-fail",
    Name: "Fail Ep",
    Type: "Episode",
    SeriesName: "Flaky Anime",
    IndexNumber: 1,
  };

  resetTestEnv(true);
  try {
    const fetchCounts = new Map<number, number>();
    let failOnce = true;

    const transport = makeTransport({
      matchEpisode: async (payloadJson) => {
        const { fileName } = JSON.parse(payloadJson) as { fileName: string };
        if (fileName.includes("Airing Anime")) return matchOk(7001, "Airing Anime", "New Ep");
        if (fileName.includes("Classic Anime")) return matchOk(7002, "Classic Anime", "Old Ep");
        return matchOk(7003, "Flaky Anime", "Fail Ep");
      },
      fetchComments: async (episodeId) => {
        fetchCounts.set(episodeId, (fetchCounts.get(episodeId) ?? 0) + 1);
        if (episodeId === 7003 && failOnce) {
          failOnce = false;
          return envelope({ ok: false, status: 500, kind: "http_error", body: null, message: "Boom" });
        }
        return commentsOk([`c-${episodeId}-${fetchCounts.get(episodeId)}`]);
      },
    });

    // Recent episode: first load fetches, replay within 30m hits cache.
    await loadDanmakuForWork(sourceId, recentWork, 1440, { transport, now });
    expect(fetchCounts.get(7001)).toBe(1);

    clock += RECENT_EPISODE_TTL_MS - 60_000; // 29m later
    await loadDanmakuForWork(sourceId, recentWork, 1440, { transport, now });
    expect(fetchCounts.get(7001)).toBe(1);

    // Past 30m TTL -> fetches again.
    clock += 120_000; // 31m total
    await loadDanmakuForWork(sourceId, recentWork, 1440, { transport, now });
    expect(fetchCounts.get(7001)).toBe(2);

    // Old episode: hits cache at 90m, expires past 2h.
    await loadDanmakuForWork(sourceId, oldWork, 1440, { transport, now });
    expect(fetchCounts.get(7002)).toBe(1);

    clock += 90 * 60 * 1000; // 90m later (< 2h)
    await loadDanmakuForWork(sourceId, oldWork, 1440, { transport, now });
    expect(fetchCounts.get(7002)).toBe(1);

    // forceRefresh bypasses valid cache.
    await loadDanmakuForWork(sourceId, oldWork, 1440, { transport, now, forceRefresh: true });
    expect(fetchCounts.get(7002)).toBe(2);

    clock += DEFAULT_COMMENT_TTL_MS + 1000; // past 2h
    await loadDanmakuForWork(sourceId, oldWork, 1440, { transport, now });
    expect(fetchCounts.get(7002)).toBe(3);

    // Failures are never cached.
    await loadDanmakuForWork(sourceId, failWork, 1440, { transport, now });
    expect(danmakuSession().status).toBe("error");
    expect(fetchCounts.get(7003)).toBe(1);

    await retryDanmakuLoad(sourceId, failWork, 1440, { transport, now });
    expect(danmakuSession().status).toBe("matched");
    expect(fetchCounts.get(7003)).toBe(2);
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("in-flight deduplication shares one request and clears entry on failure", async () => {
  const sourceId = createTestSource("inflight");
  const candidate = { episodeId: 8001, animeId: 80, animeTitle: "Dedup Show", episodeTitle: "Ep 1" };

  resetTestEnv(true);
  try {
    let fetchCalls = 0;
    const firstFetch = deferred<string>();
    const secondFetch = deferred<string>();

    const transport = makeTransport({
      fetchComments: async () => {
        fetchCalls += 1;
        return fetchCalls === 1 ? firstFetch.promise : secondFetch.promise;
      },
    });

    // Two concurrent requests for the same episodeId share 1 in-flight network call.
    const p1 = bindAndLoadDanmakuEpisode(sourceId, "item-1", candidate, { transport });
    const p2 = bindAndLoadDanmakuEpisode(sourceId, "item-2", candidate, { transport });
    expect(fetchCalls).toBe(1);

    // Fail the shared request; entry must be removed from inFlightDownloads so a retry fires a new request.
    firstFetch.resolve(
      envelope({ ok: false, status: 0, kind: "timeout", body: null, message: "Timed out" }),
    );
    await Promise.all([p1, p2]);
    expect(danmakuSession().status).toBe("error");

    const p3 = bindAndLoadDanmakuEpisode(sourceId, "item-2", candidate, { transport });
    expect(fetchCalls).toBe(2);
    secondFetch.resolve(commentsOk(["recovered"]));
    await p3;

    expect(danmakuSession()).toEqual({
      status: "matched",
      episodeId: 8001,
      label: "Dedup Show · Ep 1",
      count: 1,
      isManual: true,
    });
    expect(danmakuMatchedTitle()).toBe("Dedup Show · Ep 1");
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("searchDanDanPlayForUi guards against late responses and hydrateDanmakuPreferences persists privacyAcknowledged", async () => {
  const prevSavedPrefs = StateStore.getSetting("global", DANMAKU_PREFS_NS);
  resetTestEnv(false);
  try {
    // Preferences persistence round-trip.
    StateStore.deleteSetting("global", DANMAKU_PREFS_NS);
    const fresh = hydrateDanmakuPreferences();
    expect(fresh.enabled).toBe(false);
    expect(fresh.privacyAcknowledged).toBe(false);

    updateDanmakuPrefs({ enabled: true, privacyAcknowledged: true, opacity: 0.75 });
    danmakuPrefs.set({ ...DEFAULT_DANMAKU_PREFS });
    const hydrated = hydrateDanmakuPreferences();
    expect(hydrated.enabled).toBe(true);
    expect(hydrated.privacyAcknowledged).toBe(true);
    expect(hydrated.opacity).toBe(0.75);

    // Search generation guard: late response from query 1 must not overwrite query 2.
    const q1 = deferred<string>();
    const q2 = deferred<string>();
    const transport = makeTransport({
      searchEpisodes: async (anime) => (anime === "Old" ? q1.promise : q2.promise),
    });

    const p1 = searchDanDanPlayForUi("Old", undefined, { transport });
    const p2 = searchDanDanPlayForUi("New", undefined, { transport });
    expect(danmakuSearchLoading()).toBe(true);

    q2.resolve(
      envelope({
        body: JSON.stringify({
          animes: [{ animeId: 2, animeTitle: "New", episodes: [{ episodeId: 9002, episodeTitle: "Ep 1" }] }],
        }),
      }),
    );
    const res2 = await p2;
    expect(res2?.ok).toBe(true);
    expect(danmakuSearchLoading()).toBe(false);
    expect(danmakuSearchResults().map((c) => c.episodeId)).toEqual([9002]);

    q1.resolve(
      envelope({
        body: JSON.stringify({
          animes: [{ animeId: 1, animeTitle: "Old", episodes: [{ episodeId: 9001, episodeTitle: "Ep 1" }] }],
        }),
      }),
    );
    const res1 = await p1;
    expect(res1).toBeNull();
    expect(danmakuSearchResults().map((c) => c.episodeId)).toEqual([9002]);
  } finally {
    if (prevSavedPrefs) {
      StateStore.setSetting("global", DANMAKU_PREFS_NS, prevSavedPrefs);
    } else {
      StateStore.deleteSetting("global", DANMAKU_PREFS_NS);
    }
  }
});

test("genuine empty comment list transitions to empty status distinct from error", async () => {
  const sourceId = createTestSource("empty");
  const work: DanmakuWorkItem = { Id: "ep-empty", Name: "Quiet Ep", Type: "Episode", SeriesName: "Quiet Show", IndexNumber: 1 };

  resetTestEnv(true);
  try {
    const transport = makeTransport({
      matchEpisode: async () => matchOk(9101, "Quiet Show", "Quiet Ep"),
      fetchComments: async () => commentsOk([]),
    });

    const count = await loadDanmakuForWork(sourceId, work, 1440, { transport });
    expect(count).toBe(0);
    expect(danmakuSession()).toEqual({
      status: "empty",
      episodeId: 9101,
      label: "Quiet Show · Quiet Ep",
      isManual: false,
    });
    expect(danmakuMatchedTitle()).toBe("Quiet Show · Quiet Ep");
    expect(danmakuComments()).toEqual([]);
  } finally {
    StateStore.purgeSource(sourceId);
  }
});

test("logs sanitized danmaku auth failures and load events without leaking titles or comment text", async () => {
  const sourceId = createTestSource("logging");
  const work: DanmakuWorkItem = {
    Id: "ep-log",
    Name: "Secret Episode Title",
    Type: "Episode",
    SeriesName: "Private Anime Name",
    IndexNumber: 7,
  };
  const recorded: string[] = [];
  setLogSinkForTest({
    record(json: string) {
      recorded.push(json);
      return true;
    },
  });

  resetTestEnv(true);
  try {
    const authFailTransport = makeTransport({
      matchEpisode: async () =>
        envelope({
          ok: false,
          status: 401,
          kind: "auth_failed",
          errorCode: "401",
          message: "DanDanPlay authentication failed",
        }),
    });
    await loadDanmakuForWork(sourceId, work, 1440, { transport: authFailTransport });

    const okTransport = makeTransport({
      matchEpisode: async () => matchOk(9201, "Private Anime Name", "Secret Episode Title"),
      fetchComments: async () => commentsOk(["SUPER_PRIVATE_COMMENT_BODY"]),
    });
    await loadDanmakuForWork(sourceId, work, 1440, { transport: okTransport });

    const parsed = recorded.map((line) => JSON.parse(line) as Record<string, unknown>);
    const authEvent = parsed.find((e) => e.code === "danmaku.match_failed");
    const loadedEvent = parsed.find((e) => e.code === "danmaku.loaded");
    expect(authEvent?.module).toBe("danmaku");
    expect(authEvent?.level).toBe("error");
    expect(loadedEvent?.module).toBe("danmaku");
    expect(loadedEvent?.count).toBe(1);

    const joined = recorded.join("\n");
    expect(joined.includes("Private Anime Name")).toBe(false);
    expect(joined.includes("Secret Episode Title")).toBe(false);
    expect(joined.includes("SUPER_PRIVATE_COMMENT_BODY")).toBe(false);
  } finally {
    setLogSinkForTest(null);
    StateStore.purgeSource(sourceId);
  }
});
