import { expect, test } from "nsh/test";
import type { MediaCard } from "../../sources/catalog";
import {
  computeWorkMergeKey,
  mergeAggregatedCards,
  runAggregatedSearch,
  type ServerSearchTarget,
} from "./aggregate";

function makeCard(overrides: Partial<MediaCard> & { id: string; title: string }): MediaCard {
  return {
    kind: "movie",
    image: () => "https://example.com/poster.jpg",
    ...overrides,
  };
}

test("computeWorkMergeKey prioritizes TMDB > IMDb > TVDB > normalized title+year and isolates episodes", () => {
  expect(
    computeWorkMergeKey(
      makeCard({ id: "1", title: "Dune", providerIds: { Tmdb: "438631", Imdb: "tt1160419" } }),
    ),
  ).toBe("tmdb:movie:438631");

  expect(
    computeWorkMergeKey(
      makeCard({ id: "2", title: "Dune", providerIds: { Imdb: "TT1160419" } }),
    ),
  ).toBe("imdb:movie:tt1160419");

  const ep1 = makeCard({
    id: "e1",
    title: "Pilot",
    kind: "episode",
    series: "Frieren",
    season: 1,
    episode: 1,
    providerIds: { Tmdb: "209867" },
  });
  const ep2 = makeCard({
    id: "e2",
    title: "Second",
    kind: "episode",
    series: "Frieren",
    season: 1,
    episode: 2,
    providerIds: { Tmdb: "209867" },
  });
  expect(computeWorkMergeKey(ep1)).not.toBe(computeWorkMergeKey(ep2));
});

test("mergeAggregatedCards deduplicates cross-server matches and prefers active server as primary", () => {
  const srvA: ServerSearchTarget = { sourceId: "srv-a", sourceName: "NAS A", serverKind: "emby" };
  const srvB: ServerSearchTarget = { sourceId: "srv-b", sourceName: "Jellyfin B", serverKind: "jellyfin" };

  const merged = mergeAggregatedCards(
    [
      {
        target: srvA,
        items: [
          makeCard({ id: "a-1", title: "Dune: Part Two", year: 2024, providerIds: { Tmdb: "693134" } }),
          makeCard({ id: "a-2", title: "Only on A", year: 2023 }),
        ],
      },
      {
        target: srvB,
        items: [
          makeCard({ id: "b-9", title: "沙丘2", year: 2024, providerIds: { Tmdb: "693134" } }),
        ],
      },
    ],
    "srv-b",
  );

  expect(merged.length).toBe(2);
  const dune = merged[0]!;
  expect(dune.sourceId).toBe("srv-b");
  expect(dune.id).toBe("b-9");
  expect(dune.mergedSources?.map((s) => `${s.sourceId}:${s.itemId}`)).toEqual([
    "srv-b:b-9",
    "srv-a:a-1",
  ]);
  expect(merged[1]?.mergedSources?.length).toBe(1);
});

test("runAggregatedSearch isolates slow/failing servers and emits incremental results", async () => {
  const fast: ServerSearchTarget = { sourceId: "fast", sourceName: "Fast", serverKind: "emby" };
  const failing: ServerSearchTarget = { sourceId: "fail", sourceName: "Fail", serverKind: "jellyfin" };
  const snapshots: number[] = [];

  const res = await runAggregatedSearch(
    [fast, failing],
    "dune",
    async (target) => {
      if (target.sourceId === "fail") throw new Error("down");
      return [makeCard({ id: "f-1", title: "Dune", year: 2021 })];
    },
    {
      timeoutMs: 200,
      activeServerId: "fast",
      onIncremental: (items) => snapshots.push(items.length),
    },
  );

  expect(res.succeededCount).toBe(1);
  expect(res.failedCount).toBe(1);
  expect(res.items.length).toBe(1);
  expect(snapshots.length).toBe(2);
});
