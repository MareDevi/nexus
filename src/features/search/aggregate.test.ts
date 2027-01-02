import { expect, test } from "nsh/test";
import type { MediaCard } from "../../sources/catalog";
import {
  computeWorkMergeKey,
  hasConflictingProviderIds,
  isWeakMergeKey,
  mergeAggregatedCards,
  resolveCardPrimaryItemId,
  resolveCardPrimarySource,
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

  const merged = mergeAggregatedCards(
    [
      {
        target: srvA,
        items: [
          makeCard({ id: "42", title: "Dune: Part Two", year: 2024, providerIds: { Tmdb: "693134" } }),
          makeCard({ id: "a-2", title: "Only on A", year: 2023 }),
        ],
      },
      {
        target: srvB,
        items: [
          makeCard({ id: "42", title: "沙丘2", year: 2024, providerIds: { Tmdb: "693134" } }),
        ],
      },
    ],
    "srv-b",
  );

  expect(merged.length).toBe(2);
  const dune = merged[0]!;
  expect(dune.sourceId).toBe("srv-b");
  expect(dune.userId).toBe("u-b");
  expect(dune.serverKind).toBe("jellyfin");
  expect(dune.id).toBe("42");
  expect(dune.sourceRef).toEqual({
    sourceId: "srv-b",
    sourceName: "Jellyfin B",
    serverKind: "jellyfin",
    userId: "u-b",
    itemId: "42",
  });
  expect(dune.mergedSources?.map((s) => `${s.sourceId}:${s.userId}:${s.itemId}`)).toEqual([
    "srv-b:u-b:42",
    "srv-a:u-a:42",
  ]);
  expect(merged[1]?.mergedSources?.length).toBe(1);
  expect(merged[1]?.sourceRef?.userId).toBe("u-a");
});

test("runAggregatedSearch isolates slow/failing servers and emits incremental results", async () => {
  const fast: ServerSearchTarget = {
    sourceId: "fast",
    sourceName: "Fast",
    serverKind: "emby",
    userId: "u-fast",
  };
  const failing: ServerSearchTarget = {
    sourceId: "fail",
    sourceName: "Fail",
    serverKind: "jellyfin",
    userId: "u-fail",
  };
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
  expect(res.items[0]?.sourceRef).toEqual({
    sourceId: "fast",
    sourceName: "Fast",
    serverKind: "emby",
    userId: "u-fast",
    itemId: "f-1",
  });
  expect(snapshots.length).toBe(2);
});

test("hasConflictingProviderIds prevents merging cards that disagree on same-kind external IDs", () => {
  expect(
    hasConflictingProviderIds({ Tmdb: "100", Imdb: "tt0001" }, { Tmdb: "200", Imdb: "tt0001" }),
  ).toBe(true);
  expect(
    hasConflictingProviderIds({ Tmdb: "100", Bangumi: "123" }, { Tmdb: "100", AniList: "456" }),
  ).toBe(false);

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

  // Share the same IMDb fallback key (when TMDB differs) or same title+year fallback key with conflicting TMDB
  const merged = mergeAggregatedCards([
    {
      target: srvA,
      items: [
        makeCard({
          id: "a-1",
          title: "Solaris",
          year: 2002,
          providerIds: { Imdb: "tt0307479", Bangumi: "111" },
        }),
      ],
    },
    {
      target: srvB,
      items: [
        makeCard({
          id: "b-1",
          title: "Solaris",
          year: 2002,
          providerIds: { Imdb: "tt0307479", Bangumi: "222" },
        }),
      ],
    },
  ]);

  expect(merged.length).toBe(2);
  expect(merged[0]?.id).toBe("a-1");
  expect(merged[1]?.id).toBe("b-1");
});

test("mergeAggregatedCards breaks primary-source ties stably and keeps sourceRef aligned with mergedSources[0]", () => {
  const srvC: ServerSearchTarget = {
    sourceId: "srv-c",
    sourceName: "Server C",
    serverKind: "emby",
    userId: "u-c",
  };
  const srvA: ServerSearchTarget = {
    sourceId: "srv-a",
    sourceName: "Server A",
    serverKind: "jellyfin",
    userId: "u-a",
  };
  const merged = mergeAggregatedCards(
    [
      {
        target: srvC,
        items: [
          makeCard({
            id: "c-item",
            title: "Same",
            year: 2024,
            providerIds: { Tmdb: "900" },
          }),
        ],
      },
      {
        target: srvA,
        items: [
          makeCard({
            id: "a-item",
            title: "Same",
            year: 2024,
            providerIds: { Tmdb: "900" },
          }),
        ],
      },
    ],
    null,
  );
  expect(merged).toHaveLength(1);
  const card = merged[0]!;
  expect(card.mergedSources?.map((s) => `${s.sourceId}:${s.userId}:${s.itemId}`)).toEqual([
    "srv-a:u-a:a-item",
    "srv-c:u-c:c-item",
  ]);
  expect(card.sourceRef).toEqual({
    sourceId: "srv-a",
    sourceName: "Server A",
    serverKind: "jellyfin",
    userId: "u-a",
    itemId: "a-item",
  });
  expect(resolveCardPrimarySource(card)?.sourceId).toBe("srv-a");
  expect(resolveCardPrimaryItemId(card)).toBe("a-item");
});

test("missing season/episode never collides with Special (S00E00) and isWeakMergeKey flags weak keys", () => {
  const special = makeCard({
    id: "sp-0",
    title: "Special",
    kind: "episode",
    series: "Frieren",
    season: 0,
    episode: 0,
    isSpecial: true,
    providerIds: { Tmdb: "209867" },
  });
  const missingBothA = makeCard({
    id: "ep-unknown-a",
    title: "Special",
    kind: "episode",
    series: "Frieren",
    sourceId: "srv-a",
    userId: "u-a",
    providerIds: { Tmdb: "209867" },
  });
  const missingBothB = makeCard({
    id: "ep-unknown-b",
    title: "Special",
    kind: "episode",
    series: "Frieren",
    sourceId: "srv-b",
    userId: "u-b",
    providerIds: { Tmdb: "209867" },
  });

  const specialKey = computeWorkMergeKey(special);
  const unknownKeyA = computeWorkMergeKey(missingBothA);
  const unknownKeyB = computeWorkMergeKey(missingBothB);

  expect(specialKey).toBe("tmdb:episode:209867:s0e0");
  expect(unknownKeyA).not.toBe(specialKey);
  expect(unknownKeyA).not.toBe(unknownKeyB);
  expect(isWeakMergeKey(specialKey)).toBe(false);
  expect(isWeakMergeKey(unknownKeyA)).toBe(true);
  expect(isWeakMergeKey(computeWorkMergeKey(makeCard({ id: "m1", title: "Dune", year: 2021 })))).toBe(true);
});
