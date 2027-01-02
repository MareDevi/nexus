import { expect, test } from "nsh/test";
import {
  clearPreloadedNext,
  consumePreloadedNext,
  observeNextEpisodePrefetchBuffer,
  pauseNextEpisodePrefetch,
  preloadedNextState,
  prefetchPauseActive,
  prepareNextEpisodePreload,
  resetPrefetchPauseState,
  shouldTriggerNextPreload,
} from "./preload";
import type { EmbyMediaItem, EmbySessionAuth } from "../../lib/emby/media";

const SESSION: EmbySessionAuth = {
  kind: "emby",
  url: "https://media.example.com",
  userId: "u-1",
  token: "tok-1",
  deviceId: "dev-1",
  deviceName: "Nexus",
};

const NEXT_EP: EmbyMediaItem = {
  Id: "ep-2",
  Name: "Episode 2",
  Type: "Episode",
  SeriesId: "ser-1",
  SeriesName: "Frieren",
  ParentIndexNumber: 1,
  IndexNumber: 2,
  RunTimeTicks: 14_400_000_000,
};

test("shouldTriggerNextPreload triggers within remaining window or when cache covers remainder", () => {
  expect(
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: false,
      hasError: false,
      durationSeconds: 1440,
      positionSeconds: 1360,
      cacheDurationSeconds: 10,
    }),
  ).toBe(true);

  expect(
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: false,
      hasError: false,
      durationSeconds: 1440,
      positionSeconds: 1200,
      cacheDurationSeconds: 240,
    }),
  ).toBe(true);

  expect(
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: false,
      hasError: false,
      durationSeconds: 1440,
      positionSeconds: 600,
      cacheDurationSeconds: 30,
    }),
  ).toBe(false);

  expect(
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: true,
      hasError: false,
      durationSeconds: 1440,
      positionSeconds: 1400,
      cacheDurationSeconds: 40,
    }),
  ).toBe(false);
});

test("prepareNextEpisodePreload resolves plan idempotently and consumePreloadedNext hands it off once", async () => {
  clearPreloadedNext();
  let fetchCalls = 0;

  const first = await prepareNextEpisodePreload(SESSION, NEXT_EP, {
    fetchInfo: async () => {
      fetchCalls++;
      return { MediaSources: [] };
    },
    fetchSegments: async () => [{ kind: "intro", startSeconds: 10, endSeconds: 95, label: "Skip Intro" }],
  });

  expect(first?.status).toBe("ready");
  expect(first?.plan?.itemId).toBe("ep-2");
  expect(first?.skipSegments.length).toBe(1);
  expect(fetchCalls).toBe(1);

  // Second call for the same episode is idempotent
  const second = await prepareNextEpisodePreload(SESSION, NEXT_EP, {
    fetchInfo: async () => {
      fetchCalls++;
      return { MediaSources: [] };
    },
  });
  expect(second?.itemId).toBe("ep-2");
  expect(fetchCalls).toBe(1);

  const consumed = consumePreloadedNext("ep-2");
  expect(consumed?.plan.itemId).toBe("ep-2");
  expect(consumed?.skipSegments.length).toBe(1);
  expect(preloadedNextState()).toBeNull();
  expect(consumePreloadedNext("ep-2")).toBeNull();
});

test("clearPreloadedNext discards stale in-flight preload results", async () => {
  clearPreloadedNext();
  let resolveFetch: (() => void) | undefined;

  const pending = prepareNextEpisodePreload(SESSION, NEXT_EP, {
    fetchInfo: () =>
      new Promise((resolve) => {
        resolveFetch = () => resolve({ MediaSources: [] });
      }),
    fetchSegments: async () => [],
  });

  clearPreloadedNext();
  if (resolveFetch) resolveFetch();
  const result = await pending;
  expect(result).toBeNull();
  expect(preloadedNextState()).toBeNull();
});

test("cross-server same itemId mismatch rejects reuse and releases old transport stream", async () => {
  clearPreloadedNext();
  const clearedStreams: string[] = [];

  const preloaded = await prepareNextEpisodePreload(SESSION, NEXT_EP, {
    sourceIdentity: {
      sourceId: "srv-a",
      sourceName: "Server A",
      serverKind: "emby",
      userId: "u-1",
    },
    accountGeneration: 1,
    fromStart: true,
    fetchInfo: async () => ({
      MediaSources: [{ Id: "ms-a" }],
      PlaySessionId: "ps-a",
    }),
    fetchSegments: async () => [],
    onPlanResolved: (plan) => ({
      plan: { ...plan, streamUrl: "http://127.0.0.1:9999/stream/a" },
      transportStreamId: "stream-srv-a",
    }),
    onClearTransport: (id) => {
      clearedStreams.push(id);
    },
  });

  expect(preloaded?.status).toBe("caching");
  expect(preloaded?.sourceRef.sourceId).toBe("srv-a");
  expect(preloaded?.mediaSourceId).toBe("ms-a");

  // Different server with the exact same itemId must be rejected and release the old transport stream
  const crossServer = consumePreloadedNext({
    sourceId: "srv-b",
    userId: "u-1",
    itemId: "ep-2",
    fromStart: true,
    accountGeneration: 1,
    releaseOnMismatch: true,
  });
  expect(crossServer).toBeNull();
  expect(clearedStreams).toEqual(["stream-srv-a"]);
  expect(preloadedNextState()).toBeNull();
});

test("consumePreloadedNext rejects mediaSourceId, fromStart, accountGeneration, and liveness mismatches", async () => {
  clearPreloadedNext();

  await prepareNextEpisodePreload(SESSION, NEXT_EP, {
    sourceIdentity: {
      sourceId: "srv-a",
      sourceName: "Server A",
      serverKind: "emby",
      userId: "u-1",
    },
    accountGeneration: 2,
    fromStart: true,
    fetchInfo: async () => ({
      MediaSources: [{ Id: "ms-1080p" }],
      PlaySessionId: "ps-1",
    }),
    fetchSegments: async () => [],
  });

  // Wrong mediaSourceId
  expect(
    consumePreloadedNext({
      sourceId: "srv-a",
      userId: "u-1",
      itemId: "ep-2",
      mediaSourceId: "ms-4k",
      fromStart: true,
      accountGeneration: 2,
    }),
  ).toBeNull();

  // Wrong fromStart
  expect(
    consumePreloadedNext({
      sourceId: "srv-a",
      userId: "u-1",
      itemId: "ep-2",
      mediaSourceId: "ms-1080p",
      fromStart: false,
      accountGeneration: 2,
    }),
  ).toBeNull();

  // Stale accountGeneration
  expect(
    consumePreloadedNext({
      sourceId: "srv-a",
      userId: "u-1",
      itemId: "ep-2",
      mediaSourceId: "ms-1080p",
      fromStart: true,
      accountGeneration: 3,
    }),
  ).toBeNull();

  // Dead account liveness
  expect(
    consumePreloadedNext({
      sourceId: "srv-a",
      userId: "u-1",
      itemId: "ep-2",
      mediaSourceId: "ms-1080p",
      fromStart: true,
      accountGeneration: 2,
      isAlive: () => false,
    }),
  ).toBeNull();

  // Exact match succeeds and consumes once
  const matched = consumePreloadedNext({
    sourceId: "srv-a",
    userId: "u-1",
    itemId: "ep-2",
    mediaSourceId: "ms-1080p",
    fromStart: true,
    accountGeneration: 2,
    isAlive: () => true,
  });
  expect(matched).not.toBeNull();
  expect(matched?.plan.mediaSourceId).toBe("ms-1080p");
  expect(preloadedNextState()).toBeNull();
});

test("pause-prefetch is a persistent state, cancels a preloaded stream once, and resumes only after cache threshold and backoff", async () => {
  clearPreloadedNext();
  resetPrefetchPauseState();
  const cleared: string[] = [];

  try {
    expect(
      shouldTriggerNextPreload({
        hasNextEpisode: true,
        paused: false,
        hasError: false,
        buffering: true,
        durationSeconds: 1440,
        positionSeconds: 1360,
        cacheDurationSeconds: 0,
      }),
    ).toBe(false);
    expect(
      shouldTriggerNextPreload({
        hasNextEpisode: true,
        paused: false,
        hasError: false,
        durationSeconds: 1440,
        positionSeconds: 1360,
        cacheDurationSeconds: 0,
      }),
    ).toBe(false);

    await prepareNextEpisodePreload(SESSION, NEXT_EP, {
      fetchInfo: async () => ({ MediaSources: [{ Id: "ms-1" }], PlaySessionId: "ps-1" }),
      fetchSegments: async () => [],
      onPlanResolved: (plan) => ({
        plan: { ...plan, streamUrl: "http://127.0.0.1:9999/stream/next" },
        transportStreamId: "stream-next",
      }),
      onClearTransport: (id) => {
        cleared.push(id);
      },
    });
    expect(preloadedNextState()?.status).toBe("caching");

    // Repeated buffering samples must only cancel/register once.
    expect(pauseNextEpisodePrefetch(1000)).toBe(true);
    expect(preloadedNextState()).toBeNull();
    expect(cleared).toEqual(["stream-next"]);
    expect(pauseNextEpisodePrefetch(1100)).toBe(false);
    expect(cleared.length).toBe(1);
    expect(prefetchPauseActive()).toBe(true);

    // Cannot resume while buffering, with low cache, or during backoff.
    expect(
      observeNextEpisodePrefetchBuffer({ nowMs: 1500, buffering: true, cacheDurationSeconds: 20 }),
    ).toBe(false);
    expect(
      observeNextEpisodePrefetchBuffer({ nowMs: 1500, buffering: false, cacheDurationSeconds: 4 }),
    ).toBe(false);
    expect(
      observeNextEpisodePrefetchBuffer({ nowMs: 2000, buffering: false, cacheDurationSeconds: 10 }),
    ).toBe(false);
    // Paused state blocks direct preload registration.
    expect(
      await prepareNextEpisodePreload(SESSION, NEXT_EP, {
        fetchInfo: async () => ({ MediaSources: [] }),
      }),
    ).toBeNull();

    // Cache stable past backoff releases the pause.
    expect(
      observeNextEpisodePrefetchBuffer({ nowMs: 3000, buffering: false, cacheDurationSeconds: 10 }),
    ).toBe(true);
    expect(prefetchPauseActive()).toBe(false);
  } finally {
    resetPrefetchPauseState();
    clearPreloadedNext();
  }
});
