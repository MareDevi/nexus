import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  activeServer,
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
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
import {
  detailItem,
  detailSource,
  favoriteItems,
  openMergedSourceInDetail,
  resetMediaCaches,
  resetMediaCatalogOpenerForTest,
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
