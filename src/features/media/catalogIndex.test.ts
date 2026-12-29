import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  bootstrapAppState,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import {
  getAccountGeneration,
  invalidateAccountGeneration,
  resetAccountGenerations,
} from "../../lib/emby/sourceSession";
import { sourceItemKey } from "../../sources/catalog";
import {
  CATALOG_INDEX_SCHEMA_VERSION,
  CLASSIFICATION_OVERRIDES_SETTING_KEY,
  assignShardBucket,
  clearManualWorkCategories,
  hydrateClassificationOverrides,
  libraryCategoryMappings,
  libraryMappingKey,
  manualCategoryOverrides,
  queryIndexedWorks,
  readLibraryIndex,
  reconcileLibraryIndex,
  setLibraryCategoryMapping,
  setManualWorkCategories,
  writeLibraryIndexShards,
  type IndexCacheAdapter,
  type IndexedWorkEntry,
} from "./catalogIndex";

function makeMemoryCache(options?: { failAfterWrites?: number }): IndexCacheAdapter & {
  store: Map<string, string>;
  writes: number;
} {
  const store = new Map<string, string>();
  let writes = 0;
  return {
    store,
    get writes() {
      return writes;
    },
    readCache(key: string): string {
      return store.get(key) ?? "";
    },
    writeCache(key: string, json: string): boolean {
      writes += 1;
      if (options?.failAfterWrites !== undefined && writes > options.failAfterWrites) {
        return false;
      }
      store.set(key, json);
      return true;
    },
  };
}

function makeEntry(
  id: string,
  overrides?: Partial<IndexedWorkEntry>,
): IndexedWorkEntry {
  return {
    id,
    sourceId: "srv-1",
    sourceName: "Home Emby",
    serverKind: "emby",
    userId: "u-1",
    libraryId: "lib-1",
    libraryName: "Movies",
    kind: "movie",
    title: `Title ${id}`,
    genres: ["Action"],
    productionLocations: ["United States"],
    updatedAt: 1000,
    ...overrides,
  };
}

test("sharded write/read roundtrip and mid-write failure preserves previous complete manifest", () => {
  const server = { id: "srv-1", userId: "u-1", kind: "emby" as const };
  const cache = makeMemoryCache();
  const initialItems = [
    makeEntry("item-1"),
    makeEntry("item-2"),
    makeEntry("item-3"),
    makeEntry("item-4"),
  ];

  // Bucket assignment is deterministic
  expect(assignShardBucket("item-1", 4)).toBe(assignShardBucket("item-1", 4));

  const firstWrite = writeLibraryIndexShards(server, "lib-1", initialItems, {
    libraryName: "Movies",
    chunkSize: 2,
    batchId: "batch-v1",
    cache,
    now: 1000,
  });
  expect(firstWrite.ok).toBe(true);

  const loadedFirst = readLibraryIndex(server, "lib-1", { cache });
  expect(loadedFirst).not.toBeNull();
  expect(loadedFirst!.manifest.batchId).toBe("batch-v1");
  expect(loadedFirst!.manifest.bucketCount).toBe(2);
  expect(loadedFirst!.items.map((i) => i.id).sort()).toEqual([
    "item-1",
    "item-2",
    "item-3",
    "item-4",
  ]);

  // Simulate mid-write failure on the 2nd shard of batch-v2
  const failingCache: IndexCacheAdapter = {
    readCache: (k) => cache.readCache(k),
    writeCache: (k, v) => {
      if (k.includes("batch_2d_v2") && k.endsWith("-1")) {
        return false;
      }
      return cache.writeCache(k, v);
    },
  };

  const failedWrite = writeLibraryIndexShards(
    server,
    "lib-1",
    [makeEntry("item-new-1"), makeEntry("item-new-2"), makeEntry("item-new-3")],
    {
      libraryName: "Movies",
      chunkSize: 2,
      batchId: "batch-v2",
      cache: failingCache,
      now: 2000,
    },
  );
  expect(failedWrite.ok).toBe(false);
  if (!failedWrite.ok) {
    expect(failedWrite.reason).toBe("shard-write-failed");
  }

  // Previous complete manifest & shards remain intact and readable
  const loadedAfterFail = readLibraryIndex(server, "lib-1", { cache });
  expect(loadedAfterFail).not.toBeNull();
  expect(loadedAfterFail!.manifest.batchId).toBe("batch-v1");
  expect(loadedAfterFail!.items.map((i) => i.id).sort()).toEqual([
    "item-1",
    "item-2",
    "item-3",
    "item-4",
  ]);
});

test("reconcileLibraryIndex never deletes existing entries on partial load", () => {
  const existing = [makeEntry("a", { title: "Old A" }), makeEntry("b", { title: "Old B" })];
  const incoming = [makeEntry("a", { title: "Updated A" }), makeEntry("c", { title: "New C" })];

  const partial = reconcileLibraryIndex(existing, incoming, { complete: false });
  expect(partial.map((i) => i.id).sort()).toEqual(["a", "b", "c"]);
  expect(partial.find((i) => i.id === "a")?.title).toBe("Updated A");
  expect(partial.find((i) => i.id === "b")?.title).toBe("Old B");

  const full = reconcileLibraryIndex(existing, incoming, { complete: true });
  expect(full.map((i) => i.id)).toEqual(["a", "c"]);
});

test("queryIndexedWorks excludes hidden libraries", () => {
  const server = { id: "srv-1", userId: "u-1", kind: "emby" as const };
  const cache = makeMemoryCache();

  writeLibraryIndexShards(
    server,
    "lib-visible",
    [makeEntry("m-1", { libraryId: "lib-visible", productionLocations: ["China"] })],
    { cache },
  );
  writeLibraryIndexShards(
    server,
    "lib-hidden",
    [makeEntry("m-2", { libraryId: "lib-hidden", productionLocations: ["China"] })],
    { cache },
  );

  const visibleOnly = queryIndexedWorks(
    [{ ...server, libraryIds: ["lib-visible", "lib-hidden"] }],
    { "srv-1": ["lib-hidden"] },
    { category: "movie-cn", cache },
  );
  expect(visibleOnly.map((m) => m.entry.id)).toEqual(["m-1"]);
});

test("schema version bump invalidates index snapshot while preserving manual overrides and library mappings", () => {
  const server = { id: "srv-schema", userId: "u-1", kind: "emby" as const };
  const cache = makeMemoryCache();
  const itemKey = sourceItemKey({ sourceId: "srv-schema", userId: "u-1", itemId: "work-1" });

  try {
    hydrateClassificationOverrides(null);
    expect(setManualWorkCategories(itemKey, ["movies", "variety"])).toBe(true);
    expect(setLibraryCategoryMapping("srv-schema", "lib-anime", ["series", "animation", "anime"])).toBe(true);

    const wrote = writeLibraryIndexShards(
      server,
      "lib-anime",
      [makeEntry("work-1", { sourceId: "srv-schema", libraryId: "lib-anime" })],
      { schemaVersion: CATALOG_INDEX_SCHEMA_VERSION, cache },
    );
    expect(wrote.ok).toBe(true);

    // Reading with bumped schemaVersion returns null (requires index rebuild)
    expect(
      readLibraryIndex(server, "lib-anime", {
        schemaVersion: CATALOG_INDEX_SCHEMA_VERSION + 1,
        cache,
      }),
    ).toBeNull();

    // Clearing CacheStore + re-hydrating from StateStore preserves user overrides
    cache.store.clear();
    bootstrapAppState();

    expect(manualCategoryOverrides()[itemKey]).toEqual(["movies", "variety"]);
    expect(libraryCategoryMappings()[libraryMappingKey("srv-schema", "lib-anime")]).toEqual([
      "series",
      "animation",
      "anime",
    ]);
  } finally {
    clearManualWorkCategories(itemKey);
    setLibraryCategoryMapping("srv-schema", "lib-anime", []);
    StateStore.setSetting("global", CLASSIFICATION_OVERRIDES_SETTING_KEY, JSON.stringify({ manual: {}, libraryMappings: {} }));
    hydrateClassificationOverrides(null);
  }
});

test("logged-out account aborts pending index write and preserves previous manifest", () => {
  const now = Date.now();
  const srvId = `test-idx-logout-${now}`;
  const credId = crypto.randomUUID();
  const cache = makeMemoryCache();

  resetAccountGenerations();
  try {
    expect(saveCredential(credId, { type: "token", token: "tok-alive" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-idx",
        kind: "emby",
        name: "Index Server",
        url: "http://10.0.0.2:8096",
        userId: "u-alive",
        username: "alice",
        credentialId: credId,
      }),
    ).toBe(true);

    const server = { id: srvId, userId: "u-alive", kind: "emby" as const };
    const gen = getAccountGeneration(srvId, "u-alive");

    const okWrite = writeLibraryIndexShards(server, "lib-1", [makeEntry("keep-1", { sourceId: srvId, userId: "u-alive" })], {
      batchId: "batch-alive",
      accountGeneration: gen,
      cache,
    });
    expect(okWrite.ok).toBe(true);

    // Simulate logout (invalidate generation + delete token)
    invalidateAccountGeneration(srvId, "u-alive");
    deleteCredential(credId);

    const abortedWrite = writeLibraryIndexShards(
      server,
      "lib-1",
      [makeEntry("stale-2", { sourceId: srvId, userId: "u-alive" })],
      {
        batchId: "batch-after-logout",
        accountGeneration: gen,
        cache,
      },
    );
    expect(abortedWrite).toEqual({ ok: false, reason: "session-dead" });

    // Also test direct isAlive() callback aborting
    const abortedDirect = writeLibraryIndexShards(
      server,
      "lib-1",
      [makeEntry("stale-3", { sourceId: srvId, userId: "u-alive" })],
      {
        batchId: "batch-direct-dead",
        isAlive: () => false,
        cache,
      },
    );
    expect(abortedDirect).toEqual({ ok: false, reason: "session-dead" });

    // Previous manifest remains untouched
    const loaded = readLibraryIndex(server, "lib-1", { cache });
    expect(loaded?.manifest.batchId).toBe("batch-alive");
    expect(loaded?.items.map((i) => i.id)).toEqual(["keep-1"]);
  } finally {
    deleteCredential(credId);
    StateStore.purgeSource(srvId);
    reloadSourcesFromStore();
    resetAccountGenerations();
  }
});
