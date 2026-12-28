import { expect, test } from "nsh/test";
import {
  clearPreloadedNext,
  consumePreloadedNext,
  preloadedNextState,
  prepareNextEpisodePreload,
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
