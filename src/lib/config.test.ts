import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  activeHiddenHomeLibraryIds,
  bootstrapAppState,
  exportConfigSnapshot,
  importConfigSnapshot,
  persistActiveSourceRef,
  persistAppConfig,
  reloadSourcesFromStore,
  removeSourceRecord,
  reorderSavedSources,
  savedServers,
  savedSources,
  saveMediaServer,
  saveSourceRecord,
  setHomeLibraryVisible,
} from "./config";
import { deleteCredential, readCredential, readTokenCredential, saveCredential } from "./credentials";
import { sources } from "../sources";
import {
  DEFAULT_PLAYBACK_CACHE_MAX_MB,
  hwdecOptionsForPlatform,
  MAX_PLAYBACK_CACHE_MAX_MB,
  MIN_PLAYBACK_CACHE_MAX_MB,
  playbackCacheMaxMb,
  playbackHwdec,
  sanitizeCacheMaxMb,
  sanitizeHwdecForPlatform,
} from "../features/player/preferences";

function cleanupSources(ids: string[]): void {
  for (const id of ids) {
    StateStore.purgeSource(id);
  }
  reloadSourcesFromStore();
}

test("SQLite StateStore supports multi-account same server and isolated per-source hidden libraries", () => {
  const aliceId = `test-alice-${Date.now()}`;
  const bobId = `test-bob-${Date.now()}`;
  const credAlice = crypto.randomUUID();
  const credBob = crypto.randomUUID();

  try {
    expect(saveCredential(credAlice, { type: "token", token: "tok-alice" })).toBe(true);
    expect(saveCredential(credBob, { type: "token", token: "tok-bob" })).toBe(true);

    expect(
      saveMediaServer({
        id: aliceId,
        externalId: "shared-emby-server",
        kind: "emby",
        name: "Home Emby (Alice)",
        url: "http://192.168.1.8:8096",
        userId: "u-alice",
        username: "alice",
        credentialId: credAlice,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: bobId,
        externalId: "shared-emby-server",
        kind: "emby",
        name: "Home Emby (Bob)",
        url: "http://192.168.1.8:8096",
        userId: "u-bob",
        username: "bob",
        credentialId: credBob,
      }),
    ).toBe(true);

    expect(savedServers().some((s) => s.id === aliceId)).toBe(true);
    expect(savedServers().some((s) => s.id === bobId)).toBe(true);
    expect(readTokenCredential(credAlice)).toBe("tok-alice");
    expect(readTokenCredential(credBob)).toBe("tok-bob");

    expect(persistActiveSourceRef({ kind: "emby", id: aliceId })).toBe(true);
    setHomeLibraryVisible("lib-movies", false);
    expect(activeHiddenHomeLibraryIds().has("lib-movies")).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: bobId })).toBe(true);
    expect(activeHiddenHomeLibraryIds().has("lib-movies")).toBe(false);

    expect(persistActiveSourceRef({ kind: "emby", id: aliceId })).toBe(true);
    expect(activeHiddenHomeLibraryIds().has("lib-movies")).toBe(true);
  } finally {
    persistActiveSourceRef(null);
    deleteCredential(credAlice);
    deleteCredential(credBob);
    cleanupSources([aliceId, bobId]);
  }
});

test("polymorphic sources (local, webdav, cloud_115, unknown kind) round-trip with ordering and sync scope", () => {
  const now = Date.now();
  const localId = `test-local-${now}`;
  const davId = `test-dav-${now}`;
  const cloudId = `test-115-${now}`;
  const futureId = `test-future-${now}`;
  const cloudCred = crypto.randomUUID();

  try {
    expect(
      saveCredential(cloudCred, {
        type: "cookie",
        cookie: "UID=123; CID=456",
        userAgent: "Nexus/1.0",
      }),
    ).toBe(true);
    expect(readCredential(cloudCred)).toEqual({
      type: "cookie",
      cookie: "UID=123; CID=456",
      userAgent: "Nexus/1.0",
    });

    expect(
      saveSourceRecord({
        id: localId,
        kind: "local",
        name: "Local Anime",
        enabled: true,
        sortOrder: 0,
        syncScope: "device",
        platformScope: "linux",
        configVersion: 1,
        config: { roots: ["/mnt/anime"], watchFs: true },
        createdAt: now,
        updatedAt: now,
      }),
    ).toBe(true);

    expect(
      saveSourceRecord({
        id: davId,
        kind: "webdav",
        name: "NAS WebDAV",
        enabled: true,
        sortOrder: 1,
        accountId: "dav-user",
        syncScope: "global",
        configVersion: 1,
        config: { url: "https://dav.example.com", rootPath: "/media", username: "dav-user" },
        createdAt: now,
        updatedAt: now,
      }),
    ).toBe(true);

    expect(
      saveSourceRecord({
        id: cloudId,
        kind: "cloud_115",
        name: "My 115",
        enabled: true,
        sortOrder: 2,
        credentialId: cloudCred,
        syncScope: "global",
        configVersion: 1,
        config: { rootCid: "0", rateLimit: { qps: 2, concurrency: 2 } },
        createdAt: now,
        updatedAt: now,
      }),
    ).toBe(true);

    expect(
      saveSourceRecord({
        id: futureId,
        kind: "future_custom_source",
        name: "Future Source",
        enabled: true,
        sortOrder: 3,
        syncScope: "global",
        configVersion: 1,
        config: { endpoint: "custom://demo" },
        createdAt: now,
        updatedAt: now,
      }),
    ).toBe(true);

    expect(reorderSavedSources([cloudId, davId, localId, futureId])).toBe(true);
    const ids = savedSources()
      .filter((s) => [cloudId, davId, localId, futureId].includes(s.id))
      .map((s) => s.id);
    expect(ids).toEqual([cloudId, davId, localId, futureId]);

    // Export excludes device-scoped local source and never leaks credentialId
    const exported = JSON.parse(exportConfigSnapshot());
    const exportedIds = (exported.sources as Array<{ id: string }>).map((s) => s.id);
    expect(exportedIds).toContain(davId);
    expect(exportedIds).toContain(cloudId);
    expect(exportedIds).toContain(futureId);
    expect(exportedIds).not.toContain(localId);
    const exportedCloud = exported.sources.find((s: { id: string }) => s.id === cloudId);
    expect(exportedCloud.credentialId ?? null).toBe(null);

    // Import updates global source while preserving local credentialId and device settings
    playbackHwdec.set("no");
    expect(persistAppConfig()).toBe(true);
    exportedCloud.name = "My 115 (Synced)";
    exportedCloud.updatedAt = now + 50_000;
    expect(importConfigSnapshot(JSON.stringify(exported))).toBe(true);

    bootstrapAppState();
    const mergedCloud = savedSources().find((s) => s.id === cloudId);
    expect(mergedCloud?.name).toBe("My 115 (Synced)");
    expect(mergedCloud?.credentialId).toBe(cloudCred);
    expect(playbackHwdec()).toBe("no");

    expect(removeSourceRecord(futureId)).toBe(true);
    expect(savedSources().some((s) => s.id === futureId)).toBe(false);
  } finally {
    playbackHwdec.set("auto-safe");
    persistAppConfig();
    deleteCredential(cloudCred);
    cleanupSources([localId, davId, cloudId, futureId]);
  }
});

test("hwdec options and sanitization adapt cleanly across platforms", () => {
  expect(hwdecOptionsForPlatform("linux").map((o) => o.value)).toContain("vaapi");
  expect(hwdecOptionsForPlatform("macos").map((o) => o.value)).toContain("videotoolbox");
  expect(hwdecOptionsForPlatform("windows").map((o) => o.value)).toContain("d3d11va");

  expect(sanitizeHwdecForPlatform("vaapi", "macos")).toBe("auto-safe");
  expect(sanitizeHwdecForPlatform("videotoolbox", "linux")).toBe("auto-safe");
  expect(sanitizeHwdecForPlatform("d3d11va", "windows")).toBe("d3d11va");
  expect(sanitizeHwdecForPlatform("vulkan", "windows")).toBe("auto-safe");
});

test("playback cache limit sanitizes bounds and persists across app bootstrap", () => {
  expect(sanitizeCacheMaxMb(undefined)).toBe(DEFAULT_PLAYBACK_CACHE_MAX_MB);
  expect(sanitizeCacheMaxMb(NaN)).toBe(DEFAULT_PLAYBACK_CACHE_MAX_MB);
  expect(sanitizeCacheMaxMb("512")).toBe(DEFAULT_PLAYBACK_CACHE_MAX_MB);
  expect(sanitizeCacheMaxMb(8)).toBe(MIN_PLAYBACK_CACHE_MAX_MB);
  expect(sanitizeCacheMaxMb(512.4)).toBe(512);
  expect(sanitizeCacheMaxMb(8192)).toBe(MAX_PLAYBACK_CACHE_MAX_MB);

  try {
    playbackCacheMaxMb.set(512);
    expect(persistAppConfig()).toBe(true);
    playbackCacheMaxMb.set(DEFAULT_PLAYBACK_CACHE_MAX_MB);
    bootstrapAppState();
    expect(playbackCacheMaxMb()).toBe(512);
  } finally {
    playbackCacheMaxMb.set(DEFAULT_PLAYBACK_CACHE_MAX_MB);
    persistAppConfig();
  }
});

test("sources.jellyfin builds image URLs without /emby prefix", () => {
  const card = sources.jellyfin.card("https://media.example.com/jellyfin", {
    Id: "mv-1",
    Name: "Dune",
    Type: "Movie",
    ImageTags: { Primary: "tag-p" },
    BackdropImageTags: ["tag-b"],
  });
  expect(card.image("portrait")).toBe(
    "https://media.example.com/jellyfin/Items/mv-1/Images/Primary?maxWidth=480&quality=90&tag=tag-p",
  );
  expect(card.image("hero")).toBe(
    "https://media.example.com/jellyfin/Items/mv-1/Images/Backdrop?maxWidth=1920&quality=90&tag=tag-b",
  );

  const col = sources.jellyfin.collection("https://media.example.com/jellyfin", {
    Id: "lib-1",
    Name: "Movies",
    ImageTags: { Primary: "tag-c" },
  });
  expect(col.cover).toBe(
    "https://media.example.com/jellyfin/Items/lib-1/Images/Primary?maxWidth=640&quality=90&tag=tag-c",
  );
});
