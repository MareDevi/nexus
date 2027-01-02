import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  activeServer,
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../config";
import { deleteCredential, saveCredential } from "../credentials";
import { resetAccountGenerations } from "./sourceSession";
import {
  deleteMediaServer,
  registerSourceDeletedHandler,
  setMediaServerDeletionDepsForTest,
} from "./store";
import { resetRouteRuntimeState } from "../mediabrowser/routes";
import { getDanmakuItemOffset, setDanmakuItemOffset } from "../../features/player/danmaku/store";
import {
  getPinnedWorkVersion,
  resetVersionSelections,
  setPinnedWorkVersion,
} from "../../features/detail/versionPreferences";
import {
  currentTrack,
  getCachedMusicTrackForTest,
  playAlbumAt,
  playbackStatus,
  resetMusicStoreForTest,
  setMusicStoreDepsForTest,
  setMusicStoreEngineForTest,
} from "../../features/music/store";
import type { AudioEngine } from "../../features/music/types";
import {
  getActivePlaybackTask,
  resetPlaybackStoreDepsForTest,
  setPlaybackStoreDepsForTest,
  startPlaybackSession,
  stopPlaybackSession,
} from "../../features/player/store";
import { installDeletedSourceCleanup } from "../../features/servers/sourceDeletionCleanup";
import type { EmbyMediaItem } from "./media";
import type { MusicTrack } from "../mediabrowser/music";

function saveServer(id: string, userId: string): string {
  const credId = crypto.randomUUID();
  expect(saveCredential(credId, { type: "token", token: `tok-${id}` })).toBe(true);
  expect(
    saveMediaServer({
      id,
      externalId: `ext-${id}`,
      kind: "emby",
      name: `Server ${id}`,
      url: `https://${id}.example.com`,
      userId,
      username: userId,
      credentialId: credId,
    }),
  ).toBe(true);
  return credId;
}

function cleanupSources(ids: string[]): void {
  for (const id of ids) StateStore.purgeSource(id);
  reloadSourcesFromStore();
}

function fakeAudioEngine(): AudioEngine {
  return {
    load: async () => ({ ok: true }),
    play: async () => true,
    pause: async () => true,
    seek: async () => true,
    setVolume: async () => true,
    stop: async () => true,
    getState: async () => ({
      status: "playing",
      positionSeconds: 0,
      durationSeconds: 180,
      volume: 100,
      generationId: 1,
      eofGenerationId: null,
      error: null,
    }),
  };
}

function musicTrack(id: string): MusicTrack {
  return {
    Id: id,
    Name: `Track ${id}`,
    Type: "Audio",
    RunTimeTicks: 180 * 10_000_000,
  };
}

function configureMusicStores(activeId: string): void {
  setMusicStoreDepsForTest({
    activeServerId: () => activeId,
    resolveSession: ({ sourceId, userId }) => ({
      session: {
        kind: "emby",
        url: `https://${sourceId}.example.com`,
        userId: userId ?? "",
        token: "tok",
        deviceId: "dev",
        deviceName: "Nexus",
      },
    }),
    fetchTrackLyrics: async () => ({ synced: false, lines: [], source: "none" }),
    reportMusicPlaybackStart: async () => {},
    reportMusicPlaybackProgress: async () => {},
    reportMusicPlaybackStopped: async () => {},
    pollIntervalMs: 60_000,
  });
  setMusicStoreEngineForTest(fakeAudioEngine());
}

function upsertBinding(sourceId: string, itemId: string): void {
  expect(
    StateStore.upsertTrackerBinding(
      JSON.stringify({
        sourceId,
        itemId,
        trackerId: "trakt",
        remoteId: "movie:1",
        ownerHash: null,
        updatedAt: Date.now(),
        deletedAt: null,
      }),
    ),
  ).toBe(true);
}

test("deleting a non-active source clears only its version, danmaku, tracker, and music data", async () => {
  const suffix = crypto.randomUUID();
  const srvAId = `test-delete-a-${suffix}`;
  const srvBId = `test-delete-b-${suffix}`;
  const credA = saveServer(srvAId, "u-a");
  const credB = saveServer(srvBId, "u-b");
  installDeletedSourceCleanup();
  configureMusicStores(srvAId);

  try {
    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
    expect(
      setPinnedWorkVersion("tmdb:movie:1111", {
        sourceId: srvBId,
        userId: "u-b",
        serverKind: "emby",
        itemId: "item-b",
        mediaSourceId: "ms-b",
      }),
    ).toBe(true);
    expect(
      setPinnedWorkVersion("tmdb:movie:2222", {
        sourceId: srvAId,
        userId: "u-a",
        serverKind: "emby",
        itemId: "item-a",
        mediaSourceId: "ms-a",
      }),
    ).toBe(true);
    setDanmakuItemOffset(srvBId, "item-b", 2.5);
    setDanmakuItemOffset(srvAId, "item-a", 1.25);
    upsertBinding(srvBId, "item-b");
    upsertBinding(srvAId, "item-a");

    await playAlbumAt([musicTrack("track-b")], 0, srvBId, "u-b");
    await playAlbumAt([musicTrack("track-a")], 0, srvAId, "u-a");
    expect(getCachedMusicTrackForTest(srvBId, "track-b", "u-b")).toBeDefined();
    expect(getCachedMusicTrackForTest(srvAId, "track-a", "u-a")).toBeDefined();

    const deleted = deleteMediaServer(srvBId);
    expect(deleted?.wasActive).toBe(false);
    expect(activeServer()?.id).toBe(srvAId);

    expect(getPinnedWorkVersion("tmdb:movie:1111")).toBeNull();
    expect(getPinnedWorkVersion("tmdb:movie:2222")).not.toBeNull();
    expect(getDanmakuItemOffset(srvBId, "item-b")).toBe(0);
    expect(getDanmakuItemOffset(srvAId, "item-a")).toBe(1.25);
    expect(StateStore.listTrackerBindings(srvBId)).toBe("[]");
    expect(StateStore.listTrackerBindings(srvAId)).toContain("item-a");
    expect(getCachedMusicTrackForTest(srvBId, "track-b", "u-b")).toBeUndefined();
    expect(getCachedMusicTrackForTest(srvAId, "track-a", "u-a")).toBeDefined();
    expect(currentTrack()?.sourceId).toBe(srvAId);
  } finally {
    registerSourceDeletedHandler(undefined);
    resetMusicStoreForTest();
    resetVersionSelections();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("deleting the active source stops its playback and music sessions", async () => {
  const srvId = `test-delete-active-${crypto.randomUUID()}`;
  const credId = saveServer(srvId, "u-active");
  let activeRemoved = false;
  installDeletedSourceCleanup({ onActiveRemoved: () => { activeRemoved = true; } });
  configureMusicStores(srvId);
  resetRouteRuntimeState();
  resetAccountGenerations();
  setPlaybackStoreDepsForTest({
    fetchPlaybackInfo: async () => ({
      PlaySessionId: "ps-delete",
      MediaSources: [{ Id: "ms-delete" }],
    }),
    fetchSkipSegments: async () => [],
    fetchSeriesEpisodes: async () => [],
    createPlaybackReporter: () => ({
      start: async () => {},
      reportEvent: async () => {},
      stop: async () => {},
      dispose: () => {},
    }),
  });

  const movie: EmbyMediaItem = { Id: "m-delete", Name: "Delete Movie", Type: "Movie" };
  try {
    expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
    const plan = await startPlaybackSession(movie, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: `Server ${srvId}`,
        serverKind: "emby",
        userId: "u-active",
      },
    });
    expect(plan).not.toBeNull();
    expect(getActivePlaybackTask()).not.toBeNull();
    await playAlbumAt([musicTrack("track-active")], 0, srvId, "u-active");
    expect(currentTrack()?.sourceId).toBe(srvId);

    const deleted = deleteMediaServer(srvId, "emby");
    expect(deleted?.wasActive).toBe(true);
    expect(activeRemoved).toBe(true);
    expect(activeServer()).toBeNull();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(getActivePlaybackTask()).toBeNull();
    expect(currentTrack()).toBeNull();
    expect(playbackStatus()).toBe("idle");
  } finally {
    registerSourceDeletedHandler(undefined);
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    resetMusicStoreForTest();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("a failed persistent delete leaves source data and active sessions untouched", async () => {
  const srvId = `test-delete-fail-${crypto.randomUUID()}`;
  const credId = saveServer(srvId, "u-fail");
  let activeRemoved = false;
  installDeletedSourceCleanup({ onActiveRemoved: () => { activeRemoved = true; } });
  configureMusicStores(srvId);
  resetRouteRuntimeState();
  resetAccountGenerations();
  setPlaybackStoreDepsForTest({
    fetchPlaybackInfo: async () => ({
      PlaySessionId: "ps-delete-fail",
      MediaSources: [{ Id: "ms-delete-fail" }],
    }),
    fetchSkipSegments: async () => [],
    fetchSeriesEpisodes: async () => [],
    createPlaybackReporter: () => ({
      start: async () => {},
      reportEvent: async () => {},
      stop: async () => {},
      dispose: () => {},
    }),
  });
  setMediaServerDeletionDepsForTest({ persistDelete: () => false });

  const movie: EmbyMediaItem = { Id: "m-fail", Name: "Fail Movie", Type: "Movie" };
  try {
    expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
    expect(
      setPinnedWorkVersion("tmdb:movie:3333", {
        sourceId: srvId,
        userId: "u-fail",
        serverKind: "emby",
        itemId: "item-fail",
        mediaSourceId: "ms-fail",
      }),
    ).toBe(true);
    setDanmakuItemOffset(srvId, "item-fail", 1.5);
    upsertBinding(srvId, "item-fail");
    await playAlbumAt([musicTrack("track-fail")], 0, srvId, "u-fail");
    await startPlaybackSession(movie, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: `Server ${srvId}`,
        serverKind: "emby",
        userId: "u-fail",
      },
    });

    expect(deleteMediaServer(srvId, "emby")).toBeNull();
    expect(activeRemoved).toBe(false);
    expect(activeServer()?.id).toBe(srvId);
    expect(getPinnedWorkVersion("tmdb:movie:3333")).not.toBeNull();
    expect(getDanmakuItemOffset(srvId, "item-fail")).toBe(1.5);
    expect(StateStore.listTrackerBindings(srvId)).toContain("item-fail");
    expect(getCachedMusicTrackForTest(srvId, "track-fail", "u-fail")).toBeDefined();
    expect(getActivePlaybackTask()).not.toBeNull();
    expect(currentTrack()?.sourceId).toBe(srvId);
  } finally {
    setMediaServerDeletionDepsForTest(null);
    registerSourceDeletedHandler(undefined);
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    resetMusicStoreForTest();
    resetVersionSelections();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});
