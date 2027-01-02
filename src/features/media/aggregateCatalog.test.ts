import { expect, test } from "nsh/test";
import type { CatalogPage, MediaCard } from "../../sources/catalog";
import type { ServerSearchTarget } from "../search/aggregate";
import {
  createPaginatorState,
  fetchNextAggregatedPage,
  retryFailedServers,
} from "./aggregateCatalog";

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

test("fetchNextAggregatedPage merges sorted heads across servers with deduplication and deterministic tie-breaking", async () => {
  const pagesByServer: Record<string, CatalogPage<MediaCard>[]> = {
    "srv-a": [
      {
        items: [
          makeCard({
            id: "a-1",
            title: "Alpha",
            dateCreated: "2026-04-05T00:00:00Z",
            providerIds: { Tmdb: "100" },
          }),
          makeCard({
            id: "a-2",
            title: "Tie Movie A",
            dateCreated: "2026-04-03T00:00:00Z",
          }),
        ],
        nextCursor: "1",
      },
      {
        items: [
          makeCard({
            id: "a-3",
            title: "Gamma",
            dateCreated: "2026-04-01T00:00:00Z",
          }),
        ],
        nextCursor: null,
      },
    ],
    "srv-b": [
      {
        items: [
          // Duplicate of a-1 (same TMDB) -> deduplicated
          makeCard({
            id: "b-dup",
            title: "Alpha",
            dateCreated: "2026-04-04T00:00:00Z",
            providerIds: { Tmdb: "100" },
          }),
          // Same timestamp as a-2 -> deterministic tie-break puts srv-a before srv-b
          makeCard({
            id: "b-2",
            title: "Tie Movie B",
            dateCreated: "2026-04-03T00:00:00Z",
          }),
        ],
        nextCursor: null,
      },
    ],
  };

  const state = createPaginatorState([srvA, srvB], "DateCreated");
  const fetchPage = async (target: ServerSearchTarget, cursor: string | null) => {
    const idx = cursor ? Number(cursor) : 0;
    return pagesByServer[target.sourceId]![idx] ?? { items: [], nextCursor: null };
  };

  const page1 = await fetchNextAggregatedPage(state, [srvA, srvB], fetchPage, 2, {
    timeoutMs: 200,
  });
  expect(page1.items.map((c) => c.id)).toEqual(["a-1", "a-2"]);
  expect(page1.hasMore).toBe(true);

  const page2 = await fetchNextAggregatedPage(state, [srvA, srvB], fetchPage, 3, {
    timeoutMs: 200,
  });
  expect(page2.items.map((c) => c.id)).toEqual(["b-2", "a-3"]);
  expect(page2.hasMore).toBe(false);
});

test("offline or timed-out server does not block remaining server pagination and retry preserves emitted cards", async () => {
  let srvBOffline = true;
  const state = createPaginatorState([srvA, srvB], "DateCreated");

  const fetchPage = async (
    target: ServerSearchTarget,
    cursor: string | null,
  ): Promise<CatalogPage<MediaCard>> => {
    if (target.sourceId === "srv-b") {
      if (srvBOffline) {
        throw new Error("connection refused");
      }
      return {
        items: [
          // Duplicate of a-1 should not be re-emitted on retry
          makeCard({
            id: "b-dup-a1",
            title: "Movie A1",
            dateCreated: "2026-04-05T00:00:00Z",
            providerIds: { Tmdb: "701" },
          }),
          makeCard({
            id: "b-only",
            title: "Movie B Only",
            dateCreated: "2026-04-04T00:00:00Z",
            providerIds: { Tmdb: "702" },
          }),
        ],
        nextCursor: null,
      };
    }

    if (!cursor) {
      return {
        items: [
          makeCard({
            id: "a-1",
            title: "Movie A1",
            dateCreated: "2026-04-05T00:00:00Z",
            providerIds: { Tmdb: "701" },
          }),
        ],
        nextCursor: "1",
      };
    }
    return {
      items: [
        makeCard({
          id: "a-2",
          title: "Movie A2",
          dateCreated: "2026-04-02T00:00:00Z",
          providerIds: { Tmdb: "703" },
        }),
      ],
      nextCursor: null,
    };
  };

  const page1 = await fetchNextAggregatedPage(state, [srvA, srvB], fetchPage, 1, {
    timeoutMs: 100,
  });
  expect(page1.items.map((c) => c.id)).toEqual(["a-1"]);
  expect(page1.statuses.find((s) => s.sourceId === "srv-a")?.status).toBe("ready");
  expect(page1.statuses.find((s) => s.sourceId === "srv-b")?.status).toBe("failed");
  expect(page1.hasMore).toBe(true);

  // Retry failed srv-b without clearing emitted a-1
  srvBOffline = false;
  const retried = await retryFailedServers(state, [srvA, srvB], fetchPage, 5, {
    timeoutMs: 100,
  });

  // b-dup-a1 is deduplicated against already-emitted a-1; b-only and a-2 are emitted in sorted order
  expect(retried.items.map((c) => c.id)).toEqual(["b-only", "a-2"]);
  expect(retried.statuses.find((s) => s.sourceId === "srv-b")?.status).toBe("ready");
  expect(retried.hasMore).toBe(false);
  // Later duplicate patches the already-emitted card's sources instead of being dropped
  expect(page1.items[0]?.mergedSources?.map((s) => `${s.sourceId}:${s.itemId}`)).toEqual([
    "srv-a:a-1",
    "srv-b:b-dup-a1",
  ]);
  expect(retried.updatedItems[0]?.mergedSources?.length).toBe(2);
});

test("later-page duplicates patch emitted work sources while conflicting provider IDs remain separate", async () => {
  const pagesByServer: Record<string, CatalogPage<MediaCard>> = {
    "srv-a": {
      items: [
        makeCard({
          id: "a-shared",
          title: "Shared",
          dateCreated: "2026-04-05T00:00:00Z",
          providerIds: { Tmdb: "800" },
        }),
        makeCard({
          id: "clash-a",
          title: "Clash",
          year: 2024,
          dateCreated: "2026-04-04T00:00:00Z",
          providerIds: { Bangumi: "111" },
        }),
      ],
      nextCursor: "2",
    },
    "srv-b": {
      items: [
        makeCard({
          id: "b-shared",
          title: "Shared",
          dateCreated: "2026-04-03T00:00:00Z",
          providerIds: { Tmdb: "800" },
        }),
        makeCard({
          id: "clash-b",
          title: "Clash",
          year: 2024,
          dateCreated: "2026-04-02T00:00:00Z",
          providerIds: { Bangumi: "222" },
        }),
      ],
      nextCursor: null,
    },
  };
  let srvAPage = 0;
  const fetchPage = async (target: ServerSearchTarget): Promise<CatalogPage<MediaCard>> => {
    if (target.sourceId === "srv-b") return pagesByServer["srv-b"]!;
    srvAPage += 1;
    return srvAPage === 1
      ? pagesByServer["srv-a"]!
      : { items: [], nextCursor: null };
  };

  const state = createPaginatorState([srvA, srvB], "DateCreated");
  const page1 = await fetchNextAggregatedPage(state, [srvA, srvB], fetchPage, 1, {
    timeoutMs: 200,
  });
  expect(page1.items.map((c) => c.id)).toEqual(["a-shared"]);

  const page2 = await fetchNextAggregatedPage(state, [srvA, srvB], fetchPage, 10, {
    timeoutMs: 200,
  });
  expect(page2.items.map((c) => c.id)).toEqual(["clash-a", "clash-b"]);
  expect(page1.items[0]?.mergedSources?.map((s) => `${s.sourceId}:${s.itemId}`)).toEqual([
    "srv-a:a-shared",
    "srv-b:b-shared",
  ]);
  expect(page2.updatedItems.map((c) => c.id)).toEqual(["a-shared"]);
  expect(page2.items.filter((c) => c.id === "clash-b")).toHaveLength(1);
});
