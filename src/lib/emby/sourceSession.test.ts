import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../config";
import { deleteCredential, saveCredential } from "../credentials";
import {
  resetRouteRuntimeState,
  setActiveRouteForServer,
} from "../mediabrowser/routes";
import {
  sameSourceItem,
  sourceAccountKey,
  sourceItemKey,
  type SourceIdentity,
} from "../../sources/catalog";
import { toMediaCard } from "../../sources/emby/catalog";
import { toJellyfinMediaCard } from "../../sources/jellyfin/catalog";
import { removeSavedServer } from "./store";
import {
  getAccountGeneration,
  invalidateAccountGeneration,
  isSourceSessionAlive,
  resetAccountGenerations,
  resolveServerForSource,
  resolveSourceSession,
} from "./sourceSession";

function cleanupSources(ids: string[]): void {
  for (const id of ids) {
    StateStore.purgeSource(id);
  }
  reloadSourcesFromStore();
}

test("same itemId across different servers or accounts has distinct sourceItemKey and sameSourceItem === false", () => {
  const refA = { sourceId: "srv-a", userId: "user-1", itemId: "42" };
  const refB = { sourceId: "srv-b", userId: "user-1", itemId: "42" };
  const refC = { sourceId: "srv-a", userId: "user-2", itemId: "42" };
  const refASame = { sourceId: "srv-a", userId: "user-1", itemId: "42" };

  expect(sourceItemKey(refA)).not.toBe(sourceItemKey(refB));
  expect(sourceItemKey(refA)).not.toBe(sourceItemKey(refC));
  expect(sourceItemKey(refA)).toBe(sourceItemKey(refASame));

  expect(sameSourceItem(refA, refB)).toBe(false);
  expect(sameSourceItem(refA, refC)).toBe(false);
  expect(sameSourceItem(refA, refASame)).toBe(true);
  expect(sameSourceItem(refA, null)).toBe(false);

  expect(sourceAccountKey(refA)).not.toBe(sourceAccountKey(refC));
  expect(sourceAccountKey(refA)).toBe(sourceAccountKey(refASame));
});

test("resolveSourceSession resolves per-server active route URL and never falls back to activeServer", () => {
  const srvAId = `test-src-a-${crypto.randomUUID()}`;
  const srvBId = `test-src-b-${crypto.randomUUID()}`;
  const srvLoggedOutId = `test-src-out-${crypto.randomUUID()}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();
  const credOut = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);

    expect(
      saveMediaServer({
        id: srvAId,
        externalId: `ext-${srvAId}`,
        kind: "emby",
        name: "NAS Emby",
        url: "http://10.0.0.1:8096",
        routes: [
          { id: "primary", name: "Primary", url: "http://10.0.0.1:8096" },
          { id: "lan", name: "LAN", url: "http://192.168.1.10:8096", isLocal: true },
        ],
        userId: "u-a",
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: srvBId,
        externalId: `ext-${srvBId}`,
        kind: "jellyfin",
        name: "Remote Jellyfin",
        url: "https://jf.example.com",
        routes: [
          { id: "primary", name: "Primary", url: "https://jf.example.com" },
          { id: "mirror", name: "Mirror", url: "https://jf-mirror.example.com" },
        ],
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(
      saveMediaServer({
        id: srvLoggedOutId,
        externalId: `ext-${srvLoggedOutId}`,
        kind: "emby",
        name: "Logged Out",
        url: "http://10.0.0.9:8096",
        userId: "u-out",
        username: "charlie",
        credentialId: credOut,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);

    setActiveRouteForServer(srvAId, "lan");
    setActiveRouteForServer(srvBId, "mirror");

    const sessionA = resolveSourceSession({ sourceId: srvAId, userId: "u-a" });
    const sessionB = resolveSourceSession({ sourceId: srvBId, userId: "u-b" });

    expect(sessionA).not.toBeNull();
    expect(sessionA?.routeUrl).toBe("http://192.168.1.10:8096");
    expect(sessionA?.session.url).toBe("http://192.168.1.10:8096");
    expect(sessionA?.identity).toEqual({
      sourceId: srvAId,
      sourceName: "NAS Emby",
      serverKind: "emby",
      userId: "u-a",
    });

    expect(sessionB).not.toBeNull();
    expect(sessionB?.routeUrl).toBe("https://jf-mirror.example.com");
    expect(sessionB?.session.url).toBe("https://jf-mirror.example.com");
    expect(sessionB?.identity).toEqual({
      sourceId: srvBId,
      sourceName: "Remote Jellyfin",
      serverKind: "jellyfin",
      userId: "u-b",
    });

    // Missing sourceId, wrong userId, or missing token must return null, never activeServer
    expect(resolveServerForSource({ sourceId: "non-existent" })).toBeNull();
    expect(resolveSourceSession({ sourceId: "non-existent" })).toBeNull();
    expect(resolveSourceSession({ sourceId: srvAId, userId: "wrong-user" })).toBeNull();
    expect(resolveSourceSession({ sourceId: srvLoggedOutId, userId: "u-out" })).toBeNull();
  } finally {
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    deleteCredential(credOut);
    cleanupSources([srvAId, srvBId, srvLoggedOutId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("invalidateAccountGeneration and removeSavedServer mark prior sessions not alive", () => {
  const srvId = `test-gen-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();

  resetAccountGenerations();

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-gen" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "Gen Server",
        url: "http://10.0.0.2:8096",
        userId: "u-gen",
        username: "gen",
        credentialId: credId,
      }),
    ).toBe(true);

    const resolved = resolveSourceSession({ sourceId: srvId, userId: "u-gen" });
    expect(resolved).not.toBeNull();
    const gen0 = resolved!.accountGeneration;
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen0)).toBe(true);

    invalidateAccountGeneration(srvId, "u-gen");
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen0)).toBe(false);

    const gen1 = getAccountGeneration(srvId, "u-gen");
    expect(gen1).toBeGreaterThan(gen0);
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen1)).toBe(true);

    invalidateAccountGeneration(srvId);
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen1)).toBe(false);

    const gen2 = getAccountGeneration(srvId, "u-gen");
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen2)).toBe(true);

    removeSavedServer(srvId, "emby");
    expect(isSourceSessionAlive({ sourceId: srvId, userId: "u-gen" }, gen2)).toBe(false);
    expect(resolveSourceSession({ sourceId: srvId, userId: "u-gen" })).toBeNull();
  } finally {
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetAccountGenerations();
  }
});

test("toMediaCard and toJellyfinMediaCard attach sourceRef when given SourceIdentity", () => {
  const embyIdentity: SourceIdentity = {
    sourceId: "emby-1",
    sourceName: "Home Emby",
    serverKind: "emby",
    userId: "user-emby",
  };
  const jellyfinIdentity: SourceIdentity = {
    sourceId: "jf-1",
    sourceName: "Home Jellyfin",
    serverKind: "jellyfin",
    userId: "user-jf",
  };

  const embyCard = toMediaCard(
    "http://192.168.1.8:8096",
    { Id: "item-1", Name: "Dune", Type: "Movie" },
    embyIdentity,
  );
  expect(embyCard.sourceId).toBe("emby-1");
  expect(embyCard.sourceName).toBe("Home Emby");
  expect(embyCard.serverKind).toBe("emby");
  expect(embyCard.userId).toBe("user-emby");
  expect(embyCard.sourceRef).toEqual({
    sourceId: "emby-1",
    sourceName: "Home Emby",
    serverKind: "emby",
    userId: "user-emby",
    itemId: "item-1",
  });

  const jfCard = toJellyfinMediaCard(
    "http://192.168.1.9:8096",
    { Id: "item-1", Name: "Dune", Type: "Movie" },
    jellyfinIdentity,
  );
  expect(jfCard.sourceId).toBe("jf-1");
  expect(jfCard.sourceName).toBe("Home Jellyfin");
  expect(jfCard.serverKind).toBe("jellyfin");
  expect(jfCard.userId).toBe("user-jf");
  expect(jfCard.sourceRef).toEqual({
    sourceId: "jf-1",
    sourceName: "Home Jellyfin",
    serverKind: "jellyfin",
    userId: "user-jf",
    itemId: "item-1",
  });
  expect(sameSourceItem(embyCard.sourceRef, jfCard.sourceRef)).toBe(false);
});
