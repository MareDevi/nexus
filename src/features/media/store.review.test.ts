import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  activeServer,
  multiServerBrowseEnabled,
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
  setMultiServerBrowseEnabled,
} from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import {
  invalidateAccountGeneration,
  resetAccountGenerations,
} from "../../lib/emby/sourceSession";
import { resetRouteRuntimeState } from "../../lib/mediabrowser/routes";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { Catalog, SourceIdentity } from "../../sources/catalog";
import type { EmbyLibraryView } from "../../lib/emby/types";
import { setBrowseScope } from "./browseScope";
import {
  aggregatedHomeCards,
  detailEpisodes,
  detailEpisodesError,
  detailItem,
  detailSimilar,
  libraryItems,
  librarySortBy,
  libraryUnwatchedOnly,
  loadHomeFeed,
  loadLibraryFeed,
  loadMediaDetail,
  loadMore,
  pages,
  removeResumeItem,
  resetMediaCaches,
  resetMediaCatalogOpenerForTest,
  resolveDirectPlayTarget,
  retryDetailEpisodes,
  searchResults,
  setMediaCatalogOpenerForTest,
  toggleCardFavorite,
  toggleCardPlayed,
} from "./store";

function cleanupSources(ids: string[]): void {
  for (const id of ids) StateStore.purgeSource(id);
  reloadSourcesFromStore();
}

function registerServer(
  id: string,
  name: string,
  kind: "emby" | "jellyfin",
  url: string,
  userId: string,
): string {
  const credId = crypto.randomUUID();
  expect(saveCredential(credId, { type: "token", token: `tok-${id}` })).toBe(true);
  expect(
    saveMediaServer({
      id,
      externalId: `ext-${id}`,
      kind,
      name,
      url,
      userId,
      username: userId,
      credentialId: credId,
    }),
  ).toBe(true);
  return credId;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function identityFor(
  id: string,
  name: string,
  kind: "emby" | "jellyfin",
  userId: string,
): SourceIdentity {
  return { sourceId: id, sourceName: name, serverKind: kind, userId };
}

function makeCatalog(
  overrides: Partial<Catalog<EmbyMediaItem, EmbyLibraryView>> &
    Pick<Catalog<EmbyMediaItem, EmbyLibraryView>, "detail" | "similar" | "episodes">,
): Catalog<EmbyMediaItem, EmbyLibraryView> {
  return {
    collections: async () => [],
    home: async () => ({ resume: [], nextUp: [], latest: [], shelves: [] }),
    list: async () => ({ items: [], nextCursor: null }),
    search: async () => [],
    ...overrides,
  };
}

test("V01 writes preserve pagination session and cursor while membership changes stay paginable", async () => {
  const now = Date.now();
  const srvId = `test-v01-${now}`;
  const prevMulti = multiServerBrowseEnabled();
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  setMultiServerBrowseEnabled(false);
  const credId = registerServer(srvId, "Server A", "emby", "http://10.0.0.1:8096", "u-a");
  expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
  const source = identityFor(srvId, "Server A", "emby", "u-a");
  const m1: EmbyMediaItem = { Id: "m1", Name: "One", Type: "Movie", UserData: { IsFavorite: false, Played: false } };
  const m2: EmbyMediaItem = { Id: "m2", Name: "Two", Type: "Movie", UserData: { IsFavorite: false, Played: false } };
  const m3: EmbyMediaItem = { Id: "m3", Name: "Three", Type: "Movie", UserData: { IsFavorite: false, Played: false } };
  const listCursors: Array<string | undefined> = [];

  try {
    setMediaCatalogOpenerForTest((resolved) =>
      makeCatalog({
        ...(resolved.identity.sourceId === srvId
          ? {}
          : {}),
        list: async (query) => {
          listCursors.push(query.cursor);
          if (!query.cursor) return { items: [m1, m2], totalCount: 4, nextCursor: "2" };
          return { items: [m3], totalCount: 4, nextCursor: null };
        },
        detail: async (id) => ({ Id: id, Name: id, Type: "Movie" }),
        similar: async () => [],
        episodes: async () => [],
        setFavorite: async () => {},
        setPlayed: async () => {},
      }),
    );

    await loadLibraryFeed(undefined, true);
    expect(pages.library().cursor).toBe("2");
    expect(libraryItems().map((item) => item.Id)).toEqual(["m1", "m2"]);

    await toggleCardFavorite("m1", true, source);
    await toggleCardPlayed("m1", true, source);
    expect(pages.library().cursor).toBe("2");
    expect(libraryItems().map((item) => item.Id)).toEqual(["m1", "m2"]);

    await loadMore("library");
    expect(listCursors[listCursors.length - 1]).toBe("2");
    expect(libraryItems().map((item) => item.Id)).toEqual(["m1", "m2", "m3"]);
    expect(pages.library().cursor).toBeNull();

    // Membership-affecting filter: marking played removes the item from the unwatched list
    // without destroying the cursor needed to fetch subsequent pages.
    libraryUnwatchedOnly.set(true);
    listCursors.length = 0;
    await loadLibraryFeed(undefined, true);
    expect(pages.library().cursor).toBe("2");
    await toggleCardPlayed("m1", true, source);
    expect(libraryItems().map((item) => item.Id)).toEqual(["m2"]);
    expect(pages.library().cursor).toBe("2");
    await loadMore("library");
    expect(listCursors[listCursors.length - 1]).toBe("2");
    expect(libraryItems().map((item) => item.Id)).toEqual(["m2", "m3"]);
  } finally {
    setMultiServerBrowseEnabled(prevMulti);
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V02 aggregated home remove-resume and card favorite/played updates merge owning server batches", async () => {
  const now = Date.now();
  const srvAId = `test-v02-a-${now}`;
  const srvBId = `test-v02-b-${now}`;
  const prevMulti = multiServerBrowseEnabled();
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  const credA = registerServer(srvAId, "Server A", "emby", "http://10.0.0.2:8096", "u-a");
  const credB = registerServer(srvBId, "Server B", "jellyfin", "https://jf-b.example.com", "u-b");
  expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
  expect(setMultiServerBrowseEnabled(true)).toBe(true);
  setBrowseScope({ mode: "all" });
  const sourceA = identityFor(srvAId, "Server A", "emby", "u-a");
  const sourceB = identityFor(srvBId, "Server B", "jellyfin", "u-b");

  const aResume: EmbyMediaItem = {
    Id: "a-resume",
    Name: "Shared",
    Type: "Movie",
    ProviderIds: { Tmdb: "5" },
    UserData: { LastPlayedDate: "2026-01-01T00:00:00Z", PlaybackPositionTicks: 50_000_000 },
  };
  const bResume: EmbyMediaItem = {
    Id: "b-resume",
    Name: "Shared",
    Type: "Movie",
    ProviderIds: { Tmdb: "5" },
    UserData: { LastPlayedDate: "2026-01-02T00:00:00Z", PlaybackPositionTicks: 60_000_000 },
  };
  const aLatest: EmbyMediaItem = { Id: "a-latest", Name: "A Latest", Type: "Movie", ProviderIds: { Tmdb: "6" } };
  const bLatest: EmbyMediaItem = { Id: "b-latest", Name: "B Latest", Type: "Movie", ProviderIds: { Tmdb: "7" } };
  const hideCalls: Array<{ sourceId: string; itemId: string }> = [];
  const favoriteCalls: Array<{ sourceId: string; itemId: string; value: boolean }> = [];
  const playedCalls: Array<{ sourceId: string; itemId: string; value: boolean }> = [];

  try {
    setMediaCatalogOpenerForTest((resolved) => {
      const isA = resolved.identity.sourceId === srvAId;
      return makeCatalog({
        home: async () => ({
          resume: [isA ? aResume : bResume],
          nextUp: [],
          latest: [isA ? aLatest : bLatest],
          shelves: [],
        }),
        list: async () => ({ items: [], nextCursor: null }),
        detail: async (id) => ({ Id: id, Name: id, Type: "Movie" }),
        similar: async () => [],
        episodes: async () => [],
        hideFromResume: async (id) => {
          hideCalls.push({ sourceId: resolved.identity.sourceId, itemId: id });
        },
        setFavorite: async (id, value) => {
          favoriteCalls.push({ sourceId: resolved.identity.sourceId, itemId: id, value });
        },
        setPlayed: async (id, value) => {
          playedCalls.push({ sourceId: resolved.identity.sourceId, itemId: id, value });
        },
      });
    });

    await loadHomeFeed(true);
    const initialResume = aggregatedHomeCards()?.resume ?? [];
    expect(initialResume).toHaveLength(1);
    expect(initialResume[0]?.mergedSources?.map((s) => s.itemId)).toEqual([
      "a-resume",
      "b-resume",
    ]);

    // Active server has no single-server resumeItems in aggregated mode: removal must still work
    // and keep the other server's resume record.
    await removeResumeItem("a-resume", sourceA);
    expect(hideCalls).toEqual([{ sourceId: srvAId, itemId: "a-resume" }]);
    const afterRemove = aggregatedHomeCards()?.resume ?? [];
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0]?.sourceRef?.sourceId).toBe(srvBId);
    expect(afterRemove[0]?.mergedSources?.map((s) => s.itemId)).toEqual(["b-resume"]);

    // Card favorite/played updates for a non-active server must update aggregated cards too.
    await toggleCardFavorite("b-latest", true, sourceB);
    expect(favoriteCalls).toEqual([{ sourceId: srvBId, itemId: "b-latest", value: true }]);
    const favoriteCard = aggregatedHomeCards()?.latest.find((card) => card.id === "b-latest");
    expect(favoriteCard?.isFavorite).toBe(true);

    await toggleCardPlayed("b-latest", true, sourceB);
    expect(playedCalls).toEqual([{ sourceId: srvBId, itemId: "b-latest", value: true }]);
    const playedCard = aggregatedHomeCards()?.latest.find((card) => card.id === "b-latest");
    expect(playedCard?.isPlayed).toBe(true);
  } finally {
    setMultiServerBrowseEnabled(prevMulti);
    setBrowseScope({ mode: "all" });
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V05 stale library pagination never writes raw items into a newer query or account generation", async () => {
  const now = Date.now();
  const srvAId = `test-v05-a-${now}`;
  const srvBId = `test-v05-b-${now}`;
  const prevMulti = multiServerBrowseEnabled();
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  const credA = registerServer(srvAId, "Server A", "emby", "http://10.0.0.3:8096", "u-a");
  const credB = registerServer(srvBId, "Server B", "jellyfin", "https://jf-v05.example.com", "u-b");
  expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
  expect(setMultiServerBrowseEnabled(true)).toBe(true);
  setBrowseScope({ mode: "all" });
  const sourceA = identityFor(srvAId, "Server A", "emby", "u-a");

  const oldPage = deferred<{ items: EmbyMediaItem[]; nextCursor: null }>();
  const staleDetail = deferred<EmbyMediaItem>();
  const genPage = deferred<{ items: EmbyMediaItem[]; nextCursor: null }>();
  const genDetail = deferred<EmbyMediaItem>();
  const oldItem: EmbyMediaItem = { Id: "old-stale", Name: "Old", Type: "Movie" };
  const genStaleItem: EmbyMediaItem = { Id: "gen-stale", Name: "Gen", Type: "Movie" };
  const newItem: EmbyMediaItem = { Id: "new-current", Name: "New", Type: "Movie" };
  const bItem: EmbyMediaItem = { Id: "b-current", Name: "B", Type: "Movie" };

  try {
    setMediaCatalogOpenerForTest((resolved) => {
      const isA = resolved.identity.sourceId === srvAId;
      return makeCatalog({
        list: async (query) => {
          if (!isA) return { items: [bItem], nextCursor: null };
          if (query.sortBy === "DateCreated") return oldPage.promise;
          return { items: [newItem], nextCursor: null };
        },
        detail: async () => staleDetail.promise,
        similar: async () => [],
        episodes: async () => [],
      });
    });

    const oldLoad = loadLibraryFeed(undefined, true);
    // Switch the query while the first request is still in flight.
    librarySortBy.set("CommunityRating");
    await loadLibraryFeed(undefined, true);
    oldPage.resolve({ items: [oldItem], nextCursor: null });
    await oldLoad;

    const staleDetailLoad = loadMediaDetail(oldItem.Id, false, sourceA);
    expect(detailItem()?.Id).not.toBe(oldItem.Id);
    staleDetail.resolve({ Id: oldItem.Id, Name: "Old detail", Type: "Movie" });
    await staleDetailLoad;

    // Account-generation mismatch also drops raw entries from an otherwise accepted page.
    setMediaCatalogOpenerForTest((resolved) => {
      const isA = resolved.identity.sourceId === srvAId;
      return makeCatalog({
        list: async () => {
          if (!isA) return { items: [bItem], nextCursor: null };
          return genPage.promise;
        },
        detail: async () => genDetail.promise,
        similar: async () => [],
        episodes: async () => [],
      });
    });
    librarySortBy.set("ProductionYear");
    const genLoad = loadLibraryFeed(undefined, true);
    invalidateAccountGeneration(srvAId, "u-a");
    genPage.resolve({ items: [genStaleItem], nextCursor: null });
    await genLoad;
    // New session must have started after invalidation; check raw cache wasn't poisoned by old page.
    const genDetailLoad = loadMediaDetail(genStaleItem.Id, false, sourceA);
    expect(detailItem()?.Id).not.toBe(genStaleItem.Id);
    genDetail.resolve({ Id: genStaleItem.Id, Name: "Old detail", Type: "Movie" });
    await genDetailLoad;
  } finally {
    setMultiServerBrowseEnabled(prevMulti);
    setBrowseScope({ mode: "all" });
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("05 failed writes roll back only their own field and never replace newer successes or fresh search results", async () => {
  const now = Date.now();
  const srvId = `test-05-${now}`;
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  const credId = registerServer(srvId, "Server A", "emby", "http://10.0.0.6:8096", "u-a");
  expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
  const source = identityFor(srvId, "Server A", "emby", "u-a");
  const m1: EmbyMediaItem = { Id: "m1", Name: "One", Type: "Movie", UserData: { IsFavorite: false, Played: false } };
  const m2: EmbyMediaItem = { Id: "m2", Name: "Two", Type: "Movie", UserData: { IsFavorite: false, Played: false } };
  const favoritePending: Array<Deferred<void>> = [];
  let holdM1Favorite = true;

  try {
    setMediaCatalogOpenerForTest(() =>
      makeCatalog({
        detail: async (id) => ({ Id: id, Name: id, Type: "Movie" }),
        similar: async () => [],
        episodes: async () => [],
        setFavorite: async (id, value) => {
          if (id === "m1" && value && holdM1Favorite) {
            const pending = deferred<void>();
            favoritePending.push(pending);
            await pending.promise;
          }
        },
        setPlayed: async () => {},
      }),
    );

    libraryItems.set([m1, m2]);

    const first = toggleCardFavorite("m1", true, source);
    const second = toggleCardFavorite("m2", true, source);
    await second;
    const freshSearchCard = {
      id: "m3",
      title: "Fresh",
      kind: "movie" as const,
      sourceRef: { ...source, itemId: "m3" },
      image: () => null,
    };
    searchResults.set({ query: "fresh-query", items: [freshSearchCard] });

    favoritePending[0]!.reject(new Error("favorite failed"));
    await first;
    expect(libraryItems().find((item) => item.Id === "m1")?.UserData?.IsFavorite).toBe(false);
    expect(libraryItems().find((item) => item.Id === "m2")?.UserData?.IsFavorite).toBe(true);
    expect(searchResults()?.query).toBe("fresh-query");
    expect(searchResults()?.items.map((item) => item.id)).toEqual(["m3"]);

    // Different field success survives this field's failure.
    const favoriteAgain = toggleCardFavorite("m1", true, source);
    await toggleCardPlayed("m1", true, source);
    expect(libraryItems().find((item) => item.Id === "m1")?.UserData?.Played).toBe(true);
    favoritePending[1]!.reject(new Error("favorite failed again"));
    await favoriteAgain;
    expect(libraryItems().find((item) => item.Id === "m1")?.UserData?.IsFavorite).toBe(false);
    expect(libraryItems().find((item) => item.Id === "m1")?.UserData?.Played).toBe(true);

    // A failed older write must not roll back a newer successful write to the same field.
    const staleFavorite = toggleCardFavorite("m1", true, source);
    await toggleCardFavorite("m1", false, source);
    favoritePending[2]!.reject(new Error("stale favorite failure"));
    await staleFavorite;
    expect(libraryItems().find((item) => item.Id === "m1")?.UserData?.IsFavorite).toBe(false);
    holdM1Favorite = false;
  } finally {
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V09 direct play resolves containers to an explicit episode or detail picker without submitting the series", async () => {
  const now = Date.now();
  const srvId = `test-v09-${now}`;
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  const credId = registerServer(srvId, "Server A", "emby", "http://10.0.0.4:8096", "u-a");
  expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
  const source = identityFor(srvId, "Server A", "emby", "u-a");

  const movie: EmbyMediaItem = {
    Id: "movie-1",
    Name: "Movie",
    Type: "Movie",
    MediaSources: [{ Id: "ms-1" }],
  };
  const series: EmbyMediaItem = { Id: "series-1", Name: "Show", Type: "Series" };
  const ep1: EmbyMediaItem = {
    Id: "ep-1",
    Name: "Ep 1",
    Type: "Episode",
    SeriesId: "series-1",
    ParentIndexNumber: 1,
    IndexNumber: 1,
    UserData: { Played: true },
  };
  const ep2: EmbyMediaItem = {
    Id: "ep-2",
    Name: "Ep 2",
    Type: "Episode",
    SeriesId: "series-1",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    UserData: { PlaybackPositionTicks: 120 * 10_000_000 },
  };
  const epNoProgress: EmbyMediaItem = {
    Id: "ep-3",
    Name: "Ep 3",
    Type: "Episode",
    SeriesId: "series-2",
    ParentIndexNumber: 1,
    IndexNumber: 1,
  };

  try {
    setMediaCatalogOpenerForTest(() =>
      makeCatalog({
        detail: async (id) => {
          if (id === "movie-1") return movie;
          if (id === "series-1" || id === "series-2" || id === "series-empty" || id === "series-fail") {
            return { Id: id, Name: id, Type: "Series" };
          }
          throw new Error("not found");
        },
        similar: async () => [],
        episodes: async (item) => {
          if (item.Id === "series-1") return [ep1, ep2];
          if (item.Id === "series-2") return [epNoProgress];
          if (item.Id === "series-empty") return [];
          if (item.Id === "series-fail") throw new Error("episodes failed");
          return [];
        },
      }),
    );

    const movieResult = await resolveDirectPlayTarget("movie-1", source);
    expect(movieResult.kind).toBe("play");
    expect(movieResult.item?.Id).toBe("movie-1");

    const epResult = await resolveDirectPlayTarget("series-1", source);
    expect(epResult.kind).toBe("play");
    expect(epResult.item?.Id).toBe("ep-2");

    const pickerResult = await resolveDirectPlayTarget("series-2", source);
    expect(pickerResult.kind).toBe("open-detail");
    expect(pickerResult.itemId).toBe("series-2");
    expect(pickerResult.item).toBeUndefined();

    const emptyResult = await resolveDirectPlayTarget("series-empty", source);
    expect(emptyResult.kind).toBe("error");
    expect(emptyResult.item).toBeUndefined();
    expect(emptyResult.message).toBeTruthy();

    const failedResult = await resolveDirectPlayTarget("series-fail", source);
    expect(failedResult.kind).toBe("error");
    expect(failedResult.item).toBeUndefined();
    expect(failedResult.message).toContain("episodes failed");
  } finally {
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V10 detail commits main item first, isolates similar/episode errors, retries episodes, and drops stale switches", async () => {
  const now = Date.now();
  const srvId = `test-v10-${now}`;
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  const credId = registerServer(srvId, "Server A", "emby", "http://10.0.0.5:8096", "u-a");
  expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
  const source = identityFor(srvId, "Server A", "emby", "u-a");

  let failEpisodes = true;
  let similarPending = true;
  const similar = deferred<EmbyMediaItem[]>();
  const s3Episodes = deferred<EmbyMediaItem[]>();
  const ep2: EmbyMediaItem = { Id: "ep-2", Name: "Ep 2", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 2 };
  const ep3: EmbyMediaItem = { Id: "ep-3", Name: "Ep 3", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 3 };
  const ep4: EmbyMediaItem = { Id: "ep-4", Name: "Ep 4", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 4 };

  try {
    setMediaCatalogOpenerForTest(() =>
      makeCatalog({
        detail: async (id) => ({
          Id: id,
          Name: id,
          Type: "Series",
        }),
        similar: async () => {
          if (similarPending) {
            similarPending = false;
            return similar.promise;
          }
          return [{ Id: "sim-1", Name: "Similar", Type: "Movie" }];
        },
        episodes: async (item) => {
          if (item.Id === "s1") {
            if (failEpisodes) throw new Error("episodes down");
            return [ep2];
          }
          if (item.Id === "s3") return s3Episodes.promise;
          if (item.Id === "s4") return [ep4];
          return [];
        },
      }),
    );

    const pending = loadMediaDetail("s1", false, source);
    for (let i = 0; i < 20 && detailItem()?.Id !== "s1"; i++) await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(detailItem()?.Id).toBe("s1");
    expect(detailEpisodesError()).toBeTruthy();
    similar.resolve([{ Id: "sim-1", Name: "Similar", Type: "Movie" }]);
    await pending;
    expect(detailItem()?.Id).toBe("s1");
    expect(detailSimilar().map((item) => item.Id)).toEqual(["sim-1"]);
    expect(detailEpisodes()).toEqual([]);
    expect(detailEpisodesError()).toBeTruthy();

    failEpisodes = false;
    await retryDetailEpisodes();
    expect(detailEpisodesError()).toBeNull();
    expect(detailEpisodes().map((item) => item.Id)).toEqual(["ep-2"]);
    expect(detailItem()?.Id).toBe("s1");

    // Switch detail pages while the previous episodes request is still in flight.
    const oldLoad = loadMediaDetail("s3", false, source);
    for (let i = 0; i < 20 && detailItem()?.Id !== "s3"; i++) await Promise.resolve();
    await loadMediaDetail("s4", false, source);
    expect(detailItem()?.Id).toBe("s4");
    s3Episodes.resolve([ep3]);
    await oldLoad;
    expect(detailItem()?.Id).toBe("s4");
    expect(detailEpisodes().map((item) => item.Id)).toEqual(["ep-4"]);
  } finally {
    resetMediaCatalogOpenerForTest();
    resetMediaCaches();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});
