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
import { setBrowseScope } from "./browseScope";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import {
  invalidateAccountGeneration,
  resetAccountGenerations,
} from "../../lib/emby/sourceSession";
import { resetRouteRuntimeState } from "../../lib/mediabrowser/routes";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { Catalog, SourceIdentity } from "../../sources/catalog";
import type { EmbyLibraryView } from "../../lib/emby/types";
import {
  detailItem,
  detailMergedSources,
  detailPeerEntries,
  detailSource,
  favoriteItems,
  loadHomeFeed,
  loadLibraryFeed,
  loadMediaDetail,
  openMergedSourceInDetail,
  resetMediaCaches,
  resetMediaCatalogOpenerForTest,
  setDetailMergedSources,
  setMediaCatalogOpenerForTest,
  toggleCardFavorite,
  toggleDetailFavorite,
} from "./store";

function cleanupSources(ids: string[]): void {
  for (const id of ids) {
    StateStore.purgeSource(id);
  }
  reloadSourcesFromStore();
}

function makeFakeCatalog(
  sourceId: string,
  calls: { detail: string[]; favorite: Array<{ sourceId: string; itemId: string; value: boolean }> },
  options?: {
    onFavorite?: (itemId: string, value: boolean) => Promise<void>;
  },
): Catalog<EmbyMediaItem, EmbyLibraryView> {
  return {
    collections: async () => [],
    home: async () => ({ resume: [], nextUp: [], latest: [], shelves: [] }),
    list: async () => ({ items: [], nextCursor: null }),
    search: async () => [],
    detail: async (id) => {
      calls.detail.push(`${sourceId}:${id}`);
      return {
        Id: id,
        Name: `Item ${id} from ${sourceId}`,
        Type: "Movie",
        UserData: { IsFavorite: false, Played: false },
      };
    },
    similar: async () => [],
    episodes: async () => [],
    setFavorite: async (id, value) => {
      calls.favorite.push({ sourceId, itemId: id, value });
      if (options?.onFavorite) {
        await options.onFavorite(id, value);
      }
    },
    setPlayed: async () => {},
    hideFromResume: async () => {},
  };
}

test("openMergedSourceInDetail does not switch activeServer and binds detailSource to target", async () => {
  const now = Date.now();
  const srvAId = `test-media-a-${now}`;
  const srvBId = `test-media-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();

  const calls = { detail: [] as string[], favorite: [] as Array<{ sourceId: string; itemId: string; value: boolean }> };

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);

    expect(
      saveMediaServer({
        id: srvAId,
        externalId: "ext-a",
        kind: "emby",
        name: "Server A",
        url: "http://10.0.0.1:8096",
        userId: "u-a",
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: srvBId,
        externalId: "ext-b",
        kind: "jellyfin",
        name: "Server B",
        url: "https://jf-b.example.com",
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);

    setMediaCatalogOpenerForTest((resolved) => makeFakeCatalog(resolved.identity.sourceId, calls));

    const ok = await openMergedSourceInDetail({
      sourceId: srvBId,
      sourceName: "Server B",
      serverKind: "jellyfin",
      userId: "u-b",
      itemId: "item-99",
    });

    expect(ok).toBe(true);
    // activeServer must remain Server A
    expect(activeServer()?.id).toBe(srvAId);
    // detailSource and detailItem must bind to Server B
    expect(detailSource()?.sourceId).toBe(srvBId);
    expect(detailSource()?.userId).toBe("u-b");
    expect(detailItem()?.Id).toBe("item-99");
    expect(calls.detail).toEqual([`${srvBId}:item-99`]);
  } finally {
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

test("toggleDetailFavorite and toggleCardFavorite target clicked source and stop after logout", async () => {
  const now = Date.now();
  const srvAId = `test-write-a-${now}`;
  const srvBId = `test-write-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();

  const calls = { detail: [] as string[], favorite: [] as Array<{ sourceId: string; itemId: string; value: boolean }> };

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);

    expect(
      saveMediaServer({
        id: srvAId,
        externalId: "ext-a",
        kind: "emby",
        name: "Server A",
        url: "http://10.0.0.1:8096",
        userId: "u-a",
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: srvBId,
        externalId: "ext-b",
        kind: "jellyfin",
        name: "Server B",
        url: "https://jf-b.example.com",
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);

    // Put an item with the SAME id in Server A's favorites list to verify isolation
    favoriteItems.set([{ Id: "shared-id", Name: "A Copy", Type: "Movie", UserData: { IsFavorite: true } }]);

    let releaseWrite: (() => void) | null = null;
    setMediaCatalogOpenerForTest((resolved) =>
      makeFakeCatalog(resolved.identity.sourceId, calls, {
        onFavorite: async () => {
          if (releaseWrite) {
            await new Promise<void>((resolve) => {
              const prev = releaseWrite;
              releaseWrite = () => {
                prev?.();
                resolve();
              };
            });
          }
        },
      }),
    );

    const sourceB: SourceIdentity = {
      sourceId: srvBId,
      sourceName: "Server B",
      serverKind: "jellyfin",
      userId: "u-b",
    };

    // 1. Open Server B item in detail and toggle favorite -> writes to B, does not touch A's favorites
    await openMergedSourceInDetail({ ...sourceB, itemId: "shared-id" });
    const res1 = await toggleDetailFavorite();
    expect(res1.status).toBe("confirmed");
    expect(calls.favorite).toEqual([{ sourceId: srvBId, itemId: "shared-id", value: true }]);
    expect(activeServer()?.id).toBe(srvAId);
    expect(favoriteItems().length).toBe(1);

    // 2. Card favorite toggle targeting B writes to B and leaves A's favorites intact
    calls.favorite.length = 0;
    await toggleCardFavorite("shared-id", false, sourceB);
    expect(calls.favorite).toEqual([{ sourceId: srvBId, itemId: "shared-id", value: false }]);
    expect(favoriteItems().length).toBe(1);

    // 3. Logout / invalidate B during an in-flight detail favorite write -> stops without confirming or retrying
    calls.favorite.length = 0;
    let resolveInFlight: (() => void) | null = null;
    setMediaCatalogOpenerForTest((resolved) =>
      makeFakeCatalog(resolved.identity.sourceId, calls, {
        onFavorite: () =>
          new Promise<void>((resolve) => {
            resolveInFlight = resolve;
          }),
      }),
    );

    const inFlight = toggleDetailFavorite();
    invalidateAccountGeneration(srvBId, "u-b");
    if (resolveInFlight) (resolveInFlight as () => void)();
    const resAfterLogout = await inFlight;
    expect(resAfterLogout.status).toBe("failed");

    // 4. Subsequent toggleCardFavorite after credential deletion does not fall back to A
    calls.favorite.length = 0;
    deleteCredential(credB);
    await toggleCardFavorite("shared-id", true, sourceB);
    expect(calls.favorite).toEqual([]);
  } finally {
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

test("loadMediaDetail synchronously populates preview detailItem for aggregated home and library cards", async () => {
  const now = Date.now();
  const srvAId = `test-agg-preview-a-${now}`;
  const srvBId = `test-agg-preview-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();
  const prevMulti = multiServerBrowseEnabled();

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();

  const homeAItem: EmbyMediaItem = {
    Id: "home-a-1",
    Name: "Movie A",
    Type: "Movie",
    ImageTags: { Primary: "tag-a" },
    DateCreated: "2026-01-02T00:00:00Z",
  };
  const homeBItem: EmbyMediaItem = {
    Id: "home-b-1",
    Name: "Movie B",
    Type: "Movie",
    ImageTags: { Primary: "tag-b" },
    DateCreated: "2026-01-03T00:00:00Z",
  };
  const libBItem: EmbyMediaItem = {
    Id: "lib-b-1",
    Name: "Library Movie B",
    Type: "Movie",
    ImageTags: { Primary: "tag-lib-b" },
    DateCreated: "2026-01-04T00:00:00Z",
  };

  let releaseDetail: (() => void) | null = null;

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);

    expect(
      saveMediaServer({
        id: srvAId,
        externalId: "ext-agg-a",
        kind: "emby",
        name: "Server A",
        url: "http://10.0.0.1:8096",
        userId: "u-a",
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);
    expect(
      saveMediaServer({
        id: srvBId,
        externalId: "ext-agg-b",
        kind: "jellyfin",
        name: "Server B",
        url: "https://jf-b.example.com",
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
    expect(setMultiServerBrowseEnabled(true)).toBe(true);
    setBrowseScope({ mode: "all" });

    setMediaCatalogOpenerForTest((resolved) => {
      const isA = resolved.identity.sourceId === srvAId;
      return {
        collections: async () => [],
        home: async () => ({
          resume: [],
          nextUp: [],
          latest: [isA ? homeAItem : homeBItem],
          shelves: [],
        }),
        list: async () => ({
          items: isA ? [homeAItem] : [libBItem],
          totalCount: 1,
          nextCursor: null,
        }),
        search: async () => [],
        detail: async (id) => {
          await new Promise<void>((resolve) => {
            releaseDetail = resolve;
          });
          return {
            Id: id,
            Name: `Full ${id}`,
            Type: "Movie",
            ImageTags: { Primary: "tag-full" },
          };
        },
        similar: async () => [],
        episodes: async () => [],
      };
    });

    await loadHomeFeed(true);

    const sourceA: SourceIdentity = {
      sourceId: srvAId,
      sourceName: "Server A",
      serverKind: "emby",
      userId: "u-a",
    };
    const sourceB: SourceIdentity = {
      sourceId: srvBId,
      sourceName: "Server B",
      serverKind: "jellyfin",
      userId: "u-b",
    };

    // Clicking a secondary-server card in aggregated home must populate detailItem synchronously
    // so DetailScreen can match the shared-element poster on mount.
    const pendingB = loadMediaDetail("home-b-1", false, sourceB);
    expect(detailSource()?.sourceId).toBe(srvBId);
    expect(detailItem()?.Id).toBe("home-b-1");
    expect(detailItem()?.ImageTags?.Primary).toBe("tag-b");
    if (releaseDetail) (releaseDetail as () => void)();
    await pendingB;

    // Clicking an active-server card in aggregated home must also populate detailItem synchronously.
    const pendingA = loadMediaDetail("home-a-1", false, sourceA);
    expect(detailSource()?.sourceId).toBe(srvAId);
    expect(detailItem()?.Id).toBe("home-a-1");
    expect(detailItem()?.ImageTags?.Primary).toBe("tag-a");
    if (releaseDetail) (releaseDetail as () => void)();
    await pendingA;

    // Clicking a secondary-server card in aggregated library must also populate detailItem synchronously.
    await loadLibraryFeed(undefined, true);
    const pendingLibB = loadMediaDetail("lib-b-1", false, sourceB);
    expect(detailSource()?.sourceId).toBe(srvBId);
    expect(detailItem()?.Id).toBe("lib-b-1");
    expect(detailItem()?.ImageTags?.Primary).toBe("tag-lib-b");
    if (releaseDetail) (releaseDetail as () => void)();
    await pendingLibB;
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

test("loadMediaDetail loads peer server items/episodes in background for cross-server version comparison", async () => {
  const now = Date.now();
  const srvAId = `test-peer-a-${now}`;
  const srvBId = `test-peer-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();
  const prevMulti = multiServerBrowseEnabled();

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);

    expect(
      saveMediaServer({
        id: srvAId,
        externalId: "ext-peer-a",
        kind: "emby",
        name: "MisakaF",
        url: "http://10.0.0.31:8096",
        userId: "u-a",
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: srvBId,
        externalId: "ext-peer-b",
        kind: "jellyfin",
        name: "BackupJF",
        url: "https://jf-peer-b.example.com",
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
    setMultiServerBrowseEnabled(true);

    setMediaCatalogOpenerForTest((resolved) => {
      const sid = resolved.identity.sourceId;
      return {
        collections: async () => [],
        home: async () => ({ resume: [], nextUp: [], latest: [], shelves: [] }),
        list: async () => ({ items: [], nextCursor: null }),
        search: async () => {
          if (sid === srvBId) {
            return [
              {
                id: "series-b",
                title: "FX Kurumi",
                kind: "series",
                year: 2026,
                providerIds: { Tmdb: "55555" },
                image: () => null,
              },
            ];
          }
          return [];
        },
        detail: async (id) => {
          if (sid === srvAId) {
            return {
              Id: id,
              Name: "FX Kurumi",
              Type: "Series",
              ProductionYear: 2026,
              ProviderIds: { Tmdb: "55555" },
            };
          }
          return {
            Id: id,
            Name: "FX Kurumi",
            Type: "Series",
            ProductionYear: 2026,
            ProviderIds: { Tmdb: "55555" },
          };
        },
        similar: async () => [],
        episodes: async () => {
          if (sid === srvAId) {
            return [
              {
                Id: "ep-a2",
                Name: "Episode 2",
                Type: "Episode",
                ParentIndexNumber: 1,
                IndexNumber: 2,
                MediaSources: [{ Id: "ms-a2", Name: "MisakaF 1080p", Bitrate: 2_800_000 }],
              },
            ];
          }
          return [
            {
              Id: "ep-b2",
              Name: "Episode 2",
              Type: "Episode",
              ParentIndexNumber: 1,
              IndexNumber: 2,
              MediaSources: [{ Id: "ms-b2", Name: "BackupJF 2160p", Bitrate: 12_000_000 }],
            },
          ];
        },
      };
    });

    const sourceA: SourceIdentity = {
      sourceId: srvAId,
      sourceName: "MisakaF",
      serverKind: "emby",
      userId: "u-a",
    };

    // Case 1: detailMergedSources starts empty (e.g. opened from Continue Watching on one server),
    // multiServerBrowseEnabled is ON -> discovers matching series on Server B and loads its episodes.
    setDetailMergedSources([]);
    await loadMediaDetail("series-a", false, sourceA);
    // Wait for background peer fetch microtasks/promises to settle
    for (let i = 0; i < 20 && detailPeerEntries().length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(activeServer()?.id).toBe(srvAId);
    expect(detailPeerEntries().length).toBe(1);
    expect(detailPeerEntries()[0]?.source.sourceId).toBe(srvBId);
    expect(detailPeerEntries()[0]?.item.Id).toBe("series-b");
    expect(detailPeerEntries()[0]?.episodes.map((e) => e.Id)).toEqual(["ep-b2"]);
    expect(detailMergedSources().map((s) => s.sourceId).sort()).toEqual([srvAId, srvBId].sort());
  } finally {
    setMultiServerBrowseEnabled(prevMulti);
    setDetailMergedSources([]);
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
