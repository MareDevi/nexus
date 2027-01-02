import { expect, test } from "nsh/test";
import { sourceItemKey, type MediaCard } from "../../sources/catalog";
import type { ServerSearchTarget } from "../search/aggregate";
import {
  DEFAULT_PER_SERVER_TIMEOUT_MS,
  SMART_SHELF_ORDER,
  buildSmartCategoryShelves,
  mergeLatestCards,
  mergeNextUpCards,
  mergeResumeCards,
  runPerServerBudgeted,
} from "./aggregateHome";

const srvA: ServerSearchTarget = {
  sourceId: "srv-a",
  sourceName: "NAS A",
  serverKind: "emby",
  userId: "u-a",
};

const srvB: ServerSearchTarget = {
  sourceId: "srv-b",
  sourceName: "Jellyfin B",
  serverKind: "jellyfin",
  userId: "u-b",
};

function makeCard(overrides: Partial<MediaCard> & { id: string; title: string }): MediaCard {
  return {
    kind: "movie",
    image: () => "https://example.com/poster.jpg",
    ...overrides,
  };
}

test("mergeResumeCards sorts by lastPlayedDate desc, ignores progress as timestamp, and interleaves undated", () => {
  const merged = mergeResumeCards(
    [
      {
        target: srvA,
        items: [
          makeCard({
            id: "a-old",
            title: "Old Movie",
            progress: 95,
            lastPlayedDate: "2026-01-01T10:00:00Z",
          }),
          makeCard({
            id: "a-u1",
            title: "Undated A1",
            progress: 99,
          }),
          makeCard({
            id: "a-u2",
            title: "Undated A2",
            progress: 10,
          }),
        ],
      },
      {
        target: srvB,
        items: [
          makeCard({
            id: "b-new",
            title: "New Movie",
            progress: 5,
            lastPlayedDate: "2026-02-01T12:00:00Z",
          }),
          makeCard({
            id: "b-u1",
            title: "Undated B1",
            progress: 2,
          }),
        ],
      },
    ],
    { activeServerId: "srv-a" },
  );

  expect(merged.map((c) => c.id)).toEqual([
    "b-new",
    "a-old",
    "a-u1",
    "b-u1",
    "a-u2",
  ]);
});

test("mergeResumeCards deduplicates across servers and respects preferredSourceByKey", () => {
  const merged = mergeResumeCards(
    [
      {
        target: srvA,
        items: [
          makeCard({
            id: "a-dune",
            title: "Dune",
            providerIds: { Tmdb: "438631" },
            lastPlayedDate: "2026-03-01T10:00:00Z",
          }),
        ],
      },
      {
        target: srvB,
        items: [
          makeCard({
            id: "b-dune",
            title: "沙丘",
            providerIds: { Tmdb: "438631" },
            lastPlayedDate: "2026-03-02T10:00:00Z",
          }),
        ],
      },
    ],
    {
      activeServerId: "srv-a",
      preferredSourceByKey: { "tmdb:movie:438631": "srv-b" },
    },
  );

  expect(merged.length).toBe(1);
  expect(merged[0]?.sourceId).toBe("srv-b");
  expect(merged[0]?.mergedSources?.map((s) => s.sourceId)).toEqual(["srv-b", "srv-a"]);
  expect(merged[0]?.sourceRef).toEqual({
    sourceId: "srv-b",
    sourceName: "Jellyfin B",
    serverKind: "jellyfin",
    userId: "u-b",
    itemId: "b-dune",
  });
});

test("mergeNextUpCards removes episodes already in resumeCards, preserves specials, and splits conflicting IDs", () => {
  const resume = mergeResumeCards([
    {
      target: srvA,
      items: [
        makeCard({
          id: "ep-1-a",
          title: "Episode 1",
          kind: "episode",
          series: "Frieren",
          season: 1,
          episode: 1,
          providerIds: { Tmdb: "209867" },
          lastPlayedDate: "2026-03-05T10:00:00Z",
        }),
      ],
    },
  ]);

  const nextUp = mergeNextUpCards(
    [
      {
        target: srvA,
        items: [
          // Same episode as resume on another source -> filtered out
          makeCard({
            id: "ep-1-a",
            title: "Episode 1",
            kind: "episode",
            series: "Frieren",
            season: 1,
            episode: 1,
            providerIds: { Tmdb: "209867" },
          }),
          // Special episode S00E01
          makeCard({
            id: "sp-1",
            title: "OVA 1",
            kind: "episode",
            series: "Frieren",
            season: 0,
            episode: 1,
            isSpecial: true,
            providerIds: { Tmdb: "209867" },
          }),
          // Conflicting TMDB ID sharing same title/season/episode
          makeCard({
            id: "other-s1e2",
            title: "Episode 2",
            kind: "episode",
            series: "Echo",
            season: 1,
            episode: 2,
            providerIds: { Imdb: "tt9999", Tmdb: "111" },
          }),
        ],
      },
      {
        target: srvB,
        items: [
          // Same episode as resume on srvB -> filtered out by merge key
          makeCard({
            id: "ep-1-b",
            title: "第1集",
            kind: "episode",
            series: "葬送的芙莉莲",
            season: 1,
            episode: 1,
            providerIds: { Tmdb: "209867" },
          }),
          // Episode 2 should stay
          makeCard({
            id: "ep-2-b",
            title: "Episode 2",
            kind: "episode",
            series: "Frieren",
            season: 1,
            episode: 2,
            providerIds: { Tmdb: "209867" },
          }),
          // Same IMDb but conflicting TMDB -> must stay separate
          makeCard({
            id: "other-s1e2-b",
            title: "Episode 2",
            kind: "episode",
            series: "Echo",
            season: 1,
            episode: 2,
            providerIds: { Imdb: "tt9999", Tmdb: "222" },
          }),
        ],
      },
    ],
    resume,
    "srv-a",
  );

  expect(nextUp.map((c) => c.id)).toEqual(["sp-1", "ep-2-b", "other-s1e2", "other-s1e2-b"]);
  expect(nextUp[0]?.isSpecial).toBe(true);
});

test("mergeLatestCards sorts by newest dateCreated across merged candidates and puts unknown dates last", () => {
  const merged = mergeLatestCards(
    [
      {
        target: srvA,
        items: [
          makeCard({
            id: "a-shared",
            title: "Shared Movie",
            providerIds: { Tmdb: "500" },
            dateCreated: "2026-01-10T00:00:00Z",
          }),
          makeCard({
            id: "a-nodate",
            title: "No Date A",
          }),
        ],
      },
      {
        target: srvB,
        items: [
          // Same movie added much more recently on srvB -> boosts merged item to top
          makeCard({
            id: "b-shared",
            title: "Shared Movie",
            providerIds: { Tmdb: "500" },
            dateCreated: "2026-04-01T00:00:00Z",
          }),
          makeCard({
            id: "b-mid",
            title: "Mid Movie",
            dateCreated: "2026-02-15T00:00:00Z",
          }),
        ],
      },
    ],
    "srv-a",
  );

  expect(merged.map((c) => c.id)).toEqual(["a-shared", "b-mid", "a-nodate"]);
  expect(merged[0]?.mergedSources?.map((s) => s.sourceId)).toEqual(["srv-a", "srv-b"]);
  expect(merged[0]?.sourceRef?.itemId).toBe("a-shared");
});

test("mergeLatestCards breaks equal-richness source ties stably and aligns sourceRef with the primary source", () => {
  const srvC: ServerSearchTarget = {
    sourceId: "srv-c",
    sourceName: "Server C",
    serverKind: "emby",
    userId: "u-c",
  };
  const merged = mergeLatestCards(
    [
      {
        target: srvC,
        items: [makeCard({ id: "c-1", title: "Tie", year: 2024, providerIds: { Tmdb: "77" } })],
      },
      {
        target: srvA,
        items: [makeCard({ id: "a-1", title: "Tie", year: 2024, providerIds: { Tmdb: "77" } })],
      },
    ],
    null,
  );
  expect(merged).toHaveLength(1);
  expect(merged[0]?.sourceRef?.sourceId).toBe("srv-a");
  expect(merged[0]?.sourceRef?.itemId).toBe("a-1");
  expect(merged[0]?.mergedSources?.map((s) => s.itemId)).toEqual(["a-1", "c-1"]);
});

test("runPerServerBudgeted isolates timed-out server, supports retry-failed-only, and discards stale completions", async () => {
  expect(DEFAULT_PER_SERVER_TIMEOUT_MS).toBe(4000);

  let slowShouldFail = true;
  const firstRun = await runPerServerBudgeted(
    [srvA, srvB],
    async (target, ctx) => {
      expect(ctx.remainingMs()).toBeGreaterThan(0);
      if (target.sourceId === "srv-b" && slowShouldFail) {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      return target.sourceId;
    },
    { timeoutMs: 40, attemptId: 1 },
  );

  expect(firstRun.succeededIds).toEqual(["srv-a"]);
  expect(firstRun.timedOutIds).toEqual(["srv-b"]);
  expect(firstRun.results["srv-a"]).toBe("srv-a");
  expect(firstRun.statuses["srv-b"]?.status).toBe("timeout");

  // Retry only srv-b while preserving srv-a result
  slowShouldFail = false;
  const calledOnRetry: string[] = [];
  const retryRun = await runPerServerBudgeted(
    [srvA, srvB],
    async (target) => {
      calledOnRetry.push(target.sourceId);
      return `${target.sourceId}-retried`;
    },
    {
      timeoutMs: 100,
      attemptId: 2,
      previousResults: firstRun.results,
      previousStatuses: firstRun.statuses,
      onlySourceIds: firstRun.timedOutIds,
    },
  );

  expect(calledOnRetry).toEqual(["srv-b"]);
  expect(retryRun.results["srv-a"]).toBe("srv-a");
  expect(retryRun.results["srv-b"]).toBe("srv-b-retried");
  expect(retryRun.succeededIds).toEqual(["srv-a", "srv-b"]);

  // Stale attempt after scope/generation change is discarded
  let currentGen = 1;
  const capturedGen = currentGen;
  const settledEvents: string[] = [];
  const staleRun = await runPerServerBudgeted(
    [srvA],
    async (target) => {
      currentGen += 1; // scope changed mid-flight
      return target.sourceId;
    },
    {
      timeoutMs: 100,
      isCurrent: () => capturedGen === currentGen,
      onServerSettled: (target) => settledEvents.push(target.sourceId),
    },
  );

  expect(settledEvents).toEqual([]);
  expect(staleRun.results["srv-a"]).toBeUndefined();
});

test("buildSmartCategoryShelves separates anime series from theatrical anime movies and groups variety and regional movies", () => {
  const animeSeries = makeCard({
    id: "anime-tv",
    title: "Frieren",
    kind: "series",
    genres: ["Animation"],
    productionLocations: ["Japan"],
    sourceRef: { ...srvA, itemId: "anime-tv" },
  });
  const animeMovie = makeCard({
    id: "anime-film",
    title: "Your Name",
    kind: "movie",
    genres: ["Animation"],
    productionLocations: ["Japan"],
    sourceRef: { ...srvA, itemId: "anime-film" },
  });
  const varietyShow = makeCard({
    id: "variety-1",
    title: "Running Man",
    kind: "series",
    genres: ["Variety"],
    productionLocations: ["South Korea"],
    sourceRef: { ...srvB, itemId: "variety-1" },
  });
  const cnMovie = makeCard({
    id: "cn-movie",
    title: "Wandering Earth",
    kind: "movie",
    genres: ["Sci-Fi"],
    productionLocations: ["China"],
    sourceRef: { ...srvA, itemId: "cn-movie" },
  });
  const westernMovie = makeCard({
    id: "us-movie",
    title: "Dune",
    kind: "movie",
    genres: ["Sci-Fi"],
    productionLocations: ["United States"],
    sourceRef: { ...srvB, itemId: "us-movie" },
  });

  const shelves = buildSmartCategoryShelves([
    animeSeries,
    animeMovie,
    varietyShow,
    cnMovie,
    westernMovie,
  ]);

  expect(shelves.map((s) => s.category)).toEqual([...SMART_SHELF_ORDER]);
  const byCategory = new Map(shelves.map((s) => [s.category, s.items.map((c) => c.id)]));

  expect(byCategory.get("anime")).toEqual(["anime-tv"]);
  expect(byCategory.get("movies")).toEqual(["anime-film", "cn-movie", "us-movie"]);
  expect(byCategory.get("series")).toEqual(["anime-tv", "variety-1"]);
  expect(byCategory.get("animation")).toEqual(["anime-tv", "anime-film"]);
  expect(byCategory.get("variety")).toEqual(["variety-1"]);
  expect(byCategory.get("movie-cn")).toEqual(["cn-movie"]);
  expect(byCategory.get("movie-jp-kr")).toEqual(["anime-film"]);
  expect(byCategory.get("movie-western")).toEqual(["us-movie"]);
});

test("buildSmartCategoryShelves omits empty shelves, deduplicates per shelf, caps maxItemsPerShelf, and honors manualOverrides", () => {
  const duplicateA = makeCard({
    id: "m-1",
    title: "Movie 1",
    kind: "movie",
    genres: ["Drama"],
    sourceRef: { ...srvA, itemId: "m-1" },
  });
  const duplicateB = makeCard({
    id: "m-1",
    title: "Movie 1 Duplicate",
    kind: "movie",
    genres: ["Drama"],
    sourceRef: { ...srvA, itemId: "m-1" },
  });
  const m2 = makeCard({
    id: "m-2",
    title: "Movie 2",
    kind: "movie",
    genres: ["Drama"],
    sourceRef: { ...srvA, itemId: "m-2" },
  });
  const m3 = makeCard({
    id: "m-3",
    title: "Movie 3",
    kind: "movie",
    genres: ["Drama"],
    sourceRef: { ...srvA, itemId: "m-3" },
  });
  const overriddenBySourceKey = makeCard({
    id: "override-src",
    title: "Manual Variety",
    kind: "movie",
    genres: ["Drama"],
    sourceRef: { ...srvB, itemId: "override-src" },
  });
  const overriddenByMergeKey = makeCard({
    id: "override-merge",
    title: "Manual Anime",
    kind: "movie",
    genres: ["Drama"],
    providerIds: { Tmdb: "99999" },
    sourceRef: { ...srvB, itemId: "override-merge" },
  });

  const shelves = buildSmartCategoryShelves(
    [duplicateA, duplicateB, m2, m3, overriddenBySourceKey, overriddenByMergeKey],
    {
      maxItemsPerShelf: 2,
      manualOverrides: {
        [sourceItemKey(overriddenBySourceKey.sourceRef!)]: ["variety"],
        "tmdb:movie:99999": ["anime"],
      },
    },
  );

  expect(shelves.map((s) => s.category)).toEqual(["anime", "movies", "variety"]);
  expect(shelves.find((s) => s.category === "movies")?.items.map((c) => c.id)).toEqual([
    "m-1",
    "m-2",
  ]);
  expect(shelves.find((s) => s.category === "variety")?.items.map((c) => c.id)).toEqual([
    "override-src",
  ]);
  expect(shelves.find((s) => s.category === "anime")?.items.map((c) => c.id)).toEqual([
    "override-merge",
  ]);
});
