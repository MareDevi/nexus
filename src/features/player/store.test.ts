import { expect, test } from "nsh/test";
import { t } from "nsh/i18n";
import { DeviceInfo, SecretStore, StateStore } from "nexus-native";
import {
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import { setDiagnosticsSinkForTest } from "../../lib/diagnostics";
import type { FetchLike } from "../../lib/http";
import type { MpvTrackItem } from "./MpvSurface";
import {
  createPlaybackReporter as realCreatePlaybackReporter,
  PlaybackSourceUnavailableError,
  resolvePlaybackPlan,
  type ReporterStateSnapshot,
} from "../../lib/emby/playback";
import {
  invalidateAccountGeneration,
  resetAccountGenerations,
} from "../../lib/emby/sourceSession";
import {
  getRouteMetrics,
  resetRouteRuntimeState,
  setActiveRouteForServer,
} from "../../lib/mediabrowser/routes";
import {
  bindTrackerRemoteId,
  hydrateTrackerPreferences,
  hydrateTrackerSourceState,
  saveTrackerTokens,
  updateTrackerAccountConfig,
} from "../../lib/trackers/store";
import {
  activeVisibleSkipSegment,
  applyMpvState,
  applyMpvStats,
  applyMpvTracks,
  clearOsdHideTimer,
  clearSeriesTrackMemory,
  clearOsdHoverRegion,
  dismissSkipSegment,
  findActiveChapter,
  formatCacheSizeMb,
  formatMpvKeyName,
  formatPlaybackClock,
  formatResolutionTag,
  getActivePlaybackTask,
  handlePlaybackInterruption,
  hasMeaningfulPointerMove,
  notePlayerSeek,
  playNextEpisodeNow,
  playbackDiagnosticId,
  playerActiveSource,
  playerConfirmedPaused,
  playerCurrentItem,
  playerDismissedSkipKey,
  playerError,
  playerLoadGeneration,
  playerInternalHold,
  playerNextEpisode,
  playerOsdVisible,
  playerPaused,
  playerPlan,
  playerPointerInOsd,
  playerPosition,
  playerPrepareFailure,
  playerRecoveryNotice,
  playerRecoveryState,
  playerSelectedAudioId,
  playerSelectedSubId,
  playerSkipSegments,
  playerSourceUnavailable,
  playerStats,
  pokePlayerOsd,
  resetOsdInteractionState,
  resetPlaybackStoreDepsForTest,
  refreshTemporaryPlaybackLink,
  resolvePlayerShortcut,
  retryCurrentPlaybackRoute,
  retryPreparedPlayback,
  rewritePlanForRoute,
  selectPlayerAudioTrack,
  selectPlayerSubtitleTrack,
  setActivePlayerPopover,
  setOsdFocus,
  setPlaybackStoreDepsForTest,
  setPointerInOsd,
  startPlaybackSession,
  stopPlaybackSession,
  switchPlaybackRoute,
} from "./store";
import {
  clearPreloadedNext,
  prepareNextEpisodePreload,
  preloadedNextState,
  prefetchPauseActive,
  resetPrefetchPauseState,
} from "./preload";
import {
  hydratePlaybackPreferences,
  snapshotPlaybackPreferences,
} from "./preferences";

test("formatPlaybackClock, formatResolutionTag, and formatCacheSizeMb format HUD metrics", () => {
  expect(formatPlaybackClock(0)).toBe("00:00");
  expect(formatPlaybackClock(75)).toBe("01:15");
  expect(formatPlaybackClock(4468)).toBe("01:14:28");

  expect(formatResolutionTag(3840, 2160)).toBe("4K");
  expect(formatResolutionTag(1920, 1080)).toBe("1080p");
  expect(formatResolutionTag(1280, 720)).toBe("720p");

  expect(formatCacheSizeMb(128 * 1024 * 1024)).toBe("128 MB");
  expect(formatCacheSizeMb(2.5 * 1024 * 1024)).toBe("2.5 MB");
});

test("findActiveChapter picks the latest chapter at or before current playback position", () => {
  const chapters = [
    { index: 0, name: "序幕", startSeconds: 0 },
    { index: 1, name: "抵达厄拉科斯", startSeconds: 600 },
    { index: 2, name: "骑乘沙虫", startSeconds: 3200 },
  ];
  expect(findActiveChapter(chapters, 120)?.name).toBe("序幕");
  expect(findActiveChapter(chapters, 600)?.name).toBe("抵达厄拉科斯");
  expect(findActiveChapter(chapters, 4100)?.name).toBe("骑乘沙虫");
  expect(findActiveChapter([], 100)).toBeNull();
});

test("resolvePlayerShortcut maps Space, arrows, M, F, I, and Escape cleanly", () => {
  expect(resolvePlayerShortcut(" ")).toEqual({ type: "togglePause" });
  expect(resolvePlayerShortcut("ArrowLeft")).toEqual({ type: "seekRelative", seconds: -10 });
  expect(resolvePlayerShortcut("ArrowRight")).toEqual({ type: "seekRelative", seconds: 10 });
  expect(resolvePlayerShortcut("ArrowUp")).toEqual({ type: "volumeDelta", delta: 5 });
  expect(resolvePlayerShortcut("ArrowDown")).toEqual({ type: "volumeDelta", delta: -5 });
  expect(resolvePlayerShortcut("m")).toEqual({ type: "toggleMute" });
  expect(resolvePlayerShortcut("F")).toEqual({ type: "toggleFullscreen" });
  expect(resolvePlayerShortcut("i")).toEqual({ type: "toggleStats" });
  expect(resolvePlayerShortcut("Enter")).toEqual({ type: "skipActiveSegment" });
  expect(resolvePlayerShortcut("Escape")).toEqual({ type: "escape" });
  expect(resolvePlayerShortcut("z")).toBeNull();

  expect(formatMpvKeyName({ key: "1", modifiers: { control: true } })).toBe("Ctrl+1");
  expect(formatMpvKeyName({ key: "0", modifiers: { control: true } })).toBe("Ctrl+0");
  expect(formatMpvKeyName({ key: "S", modifiers: { control: true, shift: true } })).toBe(
    "Ctrl+Shift+s",
  );
  expect(formatMpvKeyName({ key: "g", modifiers: {} })).toBe("g");
  expect(formatMpvKeyName({ key: "F1", modifiers: {} })).toBe("F1");
  expect(formatMpvKeyName({ key: "Control", modifiers: { control: true } })).toBeNull();
});

test("activeVisibleSkipSegment respects dismissal and playbackPreferences round-trips", () => {
  const platform = DeviceInfo.platform();
  const hwdec = platform === "windows" ? "d3d11va" : platform === "macos" ? "videotoolbox" : "vaapi";
  hydratePlaybackPreferences({
    separateWindow: true,
    hwdec,
    subFontsDir: "/usr/share/fonts/anime",
    mpvConfigDir: "/home/maredevi/.config/mpv",
    autoPlayNext: true,
    skipIntroEnabled: true,
    autoSkipIntro: false,
    autoPlayCountdownSeconds: 8,
  });
  expect(snapshotPlaybackPreferences()).toEqual({
    separateWindow: true,
    hwdec,
    subFontsDir: "/usr/share/fonts/anime",
    mpvConfigDir: "/home/maredevi/.config/mpv",
    autoPlayNext: true,
    skipIntroEnabled: true,
    autoSkipIntro: false,
    autoPlayCountdownSeconds: 8,
  });

  const seg = { kind: "intro" as const, startSeconds: 50, endSeconds: 140, label: "跳过片头" };
  playerSkipSegments.set([seg]);
  playerDismissedSkipKey.set(null);
  expect(activeVisibleSkipSegment(65)?.label).toBe("跳过片头");
  dismissSkipSegment(seg);
  expect(activeVisibleSkipSegment(65)).toBeNull();

  playerSkipSegments.set([]);
  playerDismissedSkipKey.set(null);
  hydratePlaybackPreferences(null);
  expect(snapshotPlaybackPreferences().separateWindow).toBe(false);
});

test("applyMpvTracks syncs selected audio/sub track ids and OSD hover/popover keeps OSD visible", () => {
  applyMpvTracks([
    { id: 1, type: "audio", title: "英语 TrueHD", selected: false, external: false },
    { id: 2, type: "audio", title: "国语 EAC3", selected: true, external: false },
    { id: 1, type: "sub", title: "简英特效 ASS", selected: true, external: false },
  ]);
  expect(playerSelectedAudioId()).toBe(2);
  expect(playerSelectedSubId()).toBe("1");

  setPointerInOsd(true);
  expect(playerOsdVisible()).toBe(true);
  setActivePlayerPopover("tracks");
  expect(playerOsdVisible()).toBe(true);
  setActivePlayerPopover(null);
  setPointerInOsd(false);
  clearOsdHideTimer();
});

test("OSD interaction state tracks multiple hover regions, resets cleanly, and ignores zero-delta pointer moves", async () => {
  resetOsdInteractionState();
  setPointerInOsd(true, "top");
  setPointerInOsd(true, "bottom");
  setPointerInOsd(false, "top");
  expect(playerPointerInOsd()).toBe(true);
  setPointerInOsd(false, "bottom");
  expect(playerPointerInOsd()).toBe(false);

  setPointerInOsd(true, "bottom");
  setOsdFocus(true);
  resetOsdInteractionState();
  expect(playerPointerInOsd()).toBe(false);

  pokePlayerOsd(10);
  expect(playerOsdVisible()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(playerOsdVisible()).toBe(false);

  // Calling setPointerInOsd(false) for a non-hovered region or clearing on unmount must NOT wake a hidden OSD.
  setPointerInOsd(false, "top");
  expect(playerOsdVisible()).toBe(false);
  clearOsdHoverRegion("bottom");
  expect(playerOsdVisible()).toBe(false);

  expect(hasMeaningfulPointerMove(null, { x: 100, y: 100 })).toBe(true);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 100, y: 100 })).toBe(false);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 101, y: 100.5 })).toBe(false);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 103, y: 100 })).toBe(true);
  clearOsdHideTimer();
});

test("rewritePlanForRoute rewrites stream and external subtitle URLs while preserving resume position", () => {
  const plan = {
    itemId: "ep-1",
    title: "Test",
    subtitle: "",
    playSessionId: "sess-1",
    mediaSourceId: "ms-1",
    streamUrl: "https://hk.example.com/emby/Videos/ep-1/stream?Static=true",
    headers: {},
    startSeconds: 0,
    durationSeconds: 1400,
    audioTracks: [],
    subtitleTracks: [],
    externalSubtitles: [
      {
        embyIndex: 2,
        url: "https://hk.example.com/emby/Videos/ep-1/ms-1/Subtitles/2/Stream.ass",
        title: "CHS",
        lang: "zh",
        select: true,
      },
    ],
    chapters: [],
    initialAudioMpvId: 1,
    initialSubtitleMpvId: "no",
    initialAudioEmbyIndex: 1,
    initialSubtitleEmbyIndex: -1,
  };

  const rewritten = rewritePlanForRoute(
    plan,
    "https://hk.example.com",
    "https://us.example.com:8920",
    345.5,
  );
  expect(rewritten.streamUrl).toBe("https://us.example.com:8920/emby/Videos/ep-1/stream?Static=true");
  expect(rewritten.externalSubtitles[0]?.url).toBe(
    "https://us.example.com:8920/emby/Videos/ep-1/ms-1/Subtitles/2/Stream.ass",
  );
  expect(rewritten.startSeconds).toBe(345.5);
  expect(rewritten.playSessionId).toBe("sess-1");
});

function cleanupTestSources(ids: string[]): void {
  for (const id of ids) {
    StateStore.purgeSource(id);
  }
  reloadSourcesFromStore();
}

test("resolvePlaybackPlan throws PlaybackSourceUnavailableError when explicit sourceId is missing", () => {
  const session = {
    kind: "emby" as const,
    url: "http://10.0.0.1:8096",
    userId: "u-1",
    token: "tok-1",
    deviceId: "dev-1",
    deviceName: "Nexus",
  };
  const item = {
    Id: "movie-1",
    Name: "Dune",
    Type: "Movie",
    MediaSources: [{ Id: "ms-1080p" }, { Id: "ms-4k" }],
  };

  // Explicit missing sourceId must throw instead of silently falling back to sources[0]
  let thrown: unknown = null;
  try {
    resolvePlaybackPlan(session, item, null, { sourceId: "ms-missing" });
  } catch (err) {
    thrown = err;
  }
  expect(thrown instanceof PlaybackSourceUnavailableError).toBe(true);
  if (thrown instanceof PlaybackSourceUnavailableError) {
    expect(thrown.mediaSourceId).toBe("ms-missing");
    expect(thrown.availableSourceIds).toEqual(["ms-1080p", "ms-4k"]);
  }

  // Omitted sourceId still falls back to sources[0]
  const fallbackPlan = resolvePlaybackPlan(session, item, null, {});
  expect(fallbackPlan.mediaSourceId).toBe("ms-1080p");
});

test("startPlaybackSession binds to explicit targetSource, handles unavailable source, and rejects logged-out target", async () => {
  const now = Date.now();
  const srvAId = `test-play-a-${now}`;
  const srvBId = `test-play-b-${now}`;
  const srvOutId = `test-play-out-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();
  const credOut = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();

  const fetchedUrls: string[] = [];
  const reporterSessions: string[] = [];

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

    expect(
      saveMediaServer({
        id: srvOutId,
        externalId: "ext-out",
        kind: "emby",
        name: "Logged Out",
        url: "http://10.0.0.9:8096",
        userId: "u-out",
        username: "charlie",
        credentialId: credOut,
      }),
    ).toBe(true);

    // Active server is A, but we start playback targeting B
    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (session) => {
        fetchedUrls.push(`${session.url}|${session.token}`);
        return {
          PlaySessionId: "ps-b-1",
          MediaSources: [{ Id: "ms-b-1" }],
        };
      },
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: (session) => {
        reporterSessions.push(`${session.url}|${session.token}`);
        return {
          start: async () => {},
          reportEvent: async () => {},
          dispose: () => {},
          stop: async () => {},
        };
      },
    });

    const movie = { Id: "item-42", Name: "Blade Runner", Type: "Movie" };

    // 1. Explicit targetSource B binds to B even though activeServer is A
    const planB = await startPlaybackSession(movie, {
      targetSource: {
        sourceId: srvBId,
        sourceName: "Server B",
        serverKind: "jellyfin",
        userId: "u-b",
      },
    });
    expect(planB).not.toBeNull();
    expect(planB?.sourceRef?.sourceId).toBe(srvBId);
    expect(planB?.loadGeneration).toBe(1);
    expect(planB?.streamUrl.startsWith("https://jf-b.example.com")).toBe(true);
    expect(playerActiveSource()?.sourceId).toBe(srvBId);
    expect(playerLoadGeneration()).toBe(1);
    expect(fetchedUrls).toEqual(["https://jf-b.example.com|tok-b"]);
    expect(reporterSessions).toEqual(["https://jf-b.example.com|tok-b"]);

    // 2. Explicit missing sourceId sets playerSourceUnavailable without substituting sources[0]
    const unavailablePlan = await startPlaybackSession(movie, {
      sourceId: "ms-does-not-exist",
      targetSource: {
        sourceId: srvBId,
        sourceName: "Server B",
        serverKind: "jellyfin",
        userId: "u-b",
      },
    });
    expect(unavailablePlan).toBeNull();
    expect(playerPlan()).toBeNull();
    expect(playerSourceUnavailable()).toEqual({
      mediaSourceId: "ms-does-not-exist",
      availableSourceIds: ["ms-b-1"],
    });
    expect(Boolean(playerError())).toBe(true);

    // 3. Logged-out targetSource fails cleanly without falling back to activeServer A
    fetchedUrls.length = 0;
    const loggedOutPlan = await startPlaybackSession(movie, {
      targetSource: {
        sourceId: srvOutId,
        sourceName: "Logged Out",
        serverKind: "emby",
        userId: "u-out",
      },
    });
    expect(loggedOutPlan).toBeNull();
    expect(fetchedUrls.length).toBe(0);
    expect(Boolean(playerError())).toBe(true);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    deleteCredential(credOut);
    cleanupTestSources([srvAId, srvBId, srvOutId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("switchPlaybackRoute preserves task/session and increments loadGeneration even when activeServer differs", async () => {
  const now = Date.now();
  const srvAId = `test-route-a-${now}`;
  const srvBId = `test-route-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();

  let reporterCount = 0;
  let stopCount = 0;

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
        kind: "emby",
        name: "Server B",
        url: "https://route1.example.com",
        routes: [
          { id: "r1", name: "Route 1", url: "https://route1.example.com" },
          { id: "r2", name: "Route 2", url: "https://route2.example.com" },
        ],
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
    setActiveRouteForServer(srvBId, "r1");

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-keep",
        MediaSources: [{ Id: "ms-1" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => {
        reporterCount += 1;
        return {
          start: async () => {},
          reportEvent: async () => {},
          dispose: () => {},
          stop: async () => {
            stopCount += 1;
          },
        };
      },
      probeRoute: async (_server, route) => ({
        route,
        ok: true,
        identityMismatch: false,
        metrics: {
          routeId: route.id,
          url: route.url,
          latencyMs: 12,
          verified: true,
          checkedAt: Date.now(),
          successCount: 1,
          failureCount: 0,
          consecutiveFailures: 0,
        },
      }),
    });

    const plan = await startPlaybackSession(
      { Id: "ep-1", Name: "Ep 1", Type: "Episode" },
      {
        targetSource: {
          sourceId: srvBId,
          sourceName: "Server B",
          serverKind: "emby",
          userId: "u-b",
        },
      },
    );
    expect(plan).not.toBeNull();
    const taskBefore = getActivePlaybackTask();
    expect(taskBefore).not.toBeNull();
    const taskIdBefore = taskBefore!.taskId;
    playerPosition.set(123.5);

    const switched = await switchPlaybackRoute("r2", { reason: "manual" });
    expect(switched.ok).toBe(true);
    expect(switched.routeName).toBe("Route 2");

    const taskAfter = getActivePlaybackTask();
    expect(taskAfter?.taskId).toBe(taskIdBefore);
    expect(taskAfter?.playSessionId).toBe("ps-keep");
    expect(taskAfter?.loadGeneration).toBe(2);
    expect(playerLoadGeneration()).toBe(2);
    expect(playerPlan()?.loadGeneration).toBe(2);
    expect(playerPlan()?.playSessionId).toBe("ps-keep");
    expect(playerPlan()?.streamUrl.startsWith("https://route2.example.com")).toBe(true);
    expect(playerPlan()?.startSeconds).toBe(123.5);
    expect(reporterCount).toBe(1);
    expect(stopCount).toBe(0);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupTestSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("stopping playback after switching activeServer targets original account, and skips writeback after logout", async () => {
  const now = Date.now();
  const srvAId = `test-stop-a-${now}`;
  const srvBId = `test-stop-b-${now}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();

  resetRouteRuntimeState();
  resetAccountGenerations();

  const stoppedTargets: string[] = [];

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
        kind: "emby",
        name: "Server B",
        url: "http://10.0.0.2:8096",
        userId: "u-b",
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);

    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-a",
        MediaSources: [{ Id: "ms-a" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: (session) => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {
          stoppedTargets.push(`${session.url}|${session.token}`);
        },
      }),
    });

    // Start on A, switch activeServer to B while A is still logged in -> stop still targets A
    const plan1 = await startPlaybackSession({ Id: "m-1", Name: "M1", Type: "Movie" });
    expect(plan1).not.toBeNull();
    expect(persistActiveSourceRef({ kind: "emby", id: srvBId })).toBe(true);
    await stopPlaybackSession();
    expect(stoppedTargets).toEqual(["http://10.0.0.1:8096|tok-a"]);

    // Start on A again, switch activeServer to B AND invalidate/logout A -> stop must NOT send or borrow B
    stoppedTargets.length = 0;
    const plan2 = await startPlaybackSession(
      { Id: "m-2", Name: "M2", Type: "Movie" },
      {
        targetSource: {
          sourceId: srvAId,
          sourceName: "Server A",
          serverKind: "emby",
          userId: "u-a",
        },
      },
    );
    expect(plan2).not.toBeNull();
    invalidateAccountGeneration(srvAId, "u-a");
    await stopPlaybackSession();
    expect(stoppedTargets).toEqual([]);
    expect(playerPlan()).toBeNull();
    expect(playerActiveSource()).toBeNull();
    expect(getActivePlaybackTask()).toBeNull();
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupTestSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("playback diagnostics emit anonymized sourceId/serverKind/step context without tokens, signed URLs, or headers", async () => {
  const srvId = `test-diag-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  const secretToken = "secret-tok-diag-999";
  const signedStreamPath = "https://diag-r1.example.com/Videos/ep-9/stream?X-Amz-Signature=amzsig123&sig=rawsig";
  const events: Array<Record<string, unknown>> = [];

  resetRouteRuntimeState();
  resetAccountGenerations();
  setDiagnosticsSinkForTest({
    record(json: string) {
      events.push(JSON.parse(json) as Record<string, unknown>);
    },
  });

  try {
    expect(saveCredential(credId, { type: "token", token: secretToken })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-diag",
        kind: "jellyfin",
        name: "Diag Jellyfin",
        url: "https://diag-r1.example.com",
        routes: [
          { id: "r1", name: "Route 1", url: "https://diag-r1.example.com" },
          { id: "r2", name: "Route 2", url: "https://diag-r2.example.com" },
        ],
        userId: "u-diag",
        username: "diaguser",
        credentialId: credId,
      }),
    ).toBe(true);

    setActiveRouteForServer(srvId, "r1");

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-diag",
        MediaSources: [
          {
            Id: "ms-diag-1",
            DirectStreamUrl: signedStreamPath,
          },
        ],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      }),
      probeRoute: async (_server, route) => ({
        route,
        ok: true,
        identityMismatch: false,
        metrics: {
          routeId: route.id,
          url: route.url,
          latencyMs: 10,
          verified: true,
          checkedAt: Date.now(),
          successCount: 1,
          failureCount: 0,
          consecutiveFailures: 0,
        },
      }),
    });

    const targetSource = {
      sourceId: srvId,
      sourceName: "Diag Jellyfin",
      serverKind: "jellyfin" as const,
      userId: "u-diag",
    };

    const plan = await startPlaybackSession(
      { Id: "ep-9", Name: "Diag Episode", Type: "Episode" },
      { targetSource, sourceId: "ms-diag-1" },
    );
    expect(plan).not.toBeNull();

    const switched = await switchPlaybackRoute("r2", { reason: "manual" });
    expect(switched.ok).toBe(true);

    invalidateAccountGeneration(srvId, "u-diag");
    await stopPlaybackSession();

    // Also test source-unavailable failure and logged-out resolve-account failure
    resetAccountGenerations();
    const unavailable = await startPlaybackSession(
      { Id: "ep-9", Name: "Diag Episode", Type: "Episode" },
      { targetSource, sourceId: "ms-missing" },
    );
    expect(unavailable).toBeNull();

    const missingAccount = await startPlaybackSession(
      { Id: "ep-9", Name: "Diag Episode", Type: "Episode" },
      {
        targetSource: {
          sourceId: "missing-src",
          sourceName: "Missing",
          serverKind: "emby",
          userId: "u-none",
        },
      },
    );
    expect(missingAccount).toBeNull();

    const byCodeAndStep = (code: string, step: string) =>
      events.find(
        (ev) =>
          ev.code === code &&
          typeof ev.context === "object" &&
          ev.context !== null &&
          (ev.context as Record<string, unknown>).step === step,
      );

    const prepareEv = byCodeAndStep("playback.prepare", "resolve-account");
    const infoEv = byCodeAndStep("playback.info", "playback-info");
    const routeSwitchEv = byCodeAndStep("playback.fallback", "route-switch");
    const stopFailedEv = byCodeAndStep("progress.stop_failed", "stop-report");
    const unavailableEv = byCodeAndStep("playback.failed", "source-unavailable");
    const resolveFailedEv = byCodeAndStep("playback.failed", "resolve-account");

    expect(prepareEv).toBeDefined();
    expect(infoEv).toBeDefined();
    expect(routeSwitchEv).toBeDefined();
    expect(stopFailedEv).toBeDefined();
    expect(unavailableEv).toBeDefined();
    expect(resolveFailedEv).toBeDefined();
    if (!infoEv || !routeSwitchEv || !unavailableEv || !resolveFailedEv) {
      throw new Error("missing playback diagnostic event");
    }

    const infoCtx = infoEv.context as Record<string, unknown>;
    expect(infoCtx.sourceId).toBe(srvId);
    expect(infoCtx.serverKind).toBe("jellyfin");
    expect(infoCtx.mediaSourceId).toBe("ms-diag-1");
    expect(infoCtx.loadGeneration).toBe(1);

    const routeSwitchCtx = routeSwitchEv.context as Record<string, unknown>;
    expect(routeSwitchCtx.sourceId).toBe(srvId);
    expect(routeSwitchCtx.serverKind).toBe("jellyfin");
    expect(routeSwitchCtx.loadGeneration).toBe(2);

    const unavailableCtx = unavailableEv.context as Record<string, unknown>;
    const resolveFailedCtx = resolveFailedEv.context as Record<string, unknown>;
    expect(unavailableCtx.mediaSourceId).toBe("ms-missing");
    expect(resolveFailedCtx.sourceId).toBe("missing-src");
    expect(resolveFailedCtx.serverKind).toBe("emby");

    // Verify no diagnostic payload leaks tokens, signed URLs, streamUrl, headers, or raw URLs
    for (const ev of events) {
      const ctx = ev.context as Record<string, unknown> | undefined;
      expect(ctx).toBeDefined();
      expect(typeof ctx?.sourceId).toBe("string");
      expect(typeof ctx?.serverKind).toBe("string");
      expect(typeof ctx?.step).toBe("string");
      expect("token" in (ctx ?? {})).toBe(false);
      expect("streamUrl" in (ctx ?? {})).toBe(false);
      expect("headers" in (ctx ?? {})).toBe(false);
      expect("url" in (ctx ?? {})).toBe(false);

      const serialized = JSON.stringify(ev);
      expect(serialized.includes(secretToken)).toBe(false);
      expect(serialized.includes("X-Amz-Signature")).toBe(false);
      expect(serialized.includes("rawsig")).toBe(false);
      expect(serialized.includes("diag-r1.example.com")).toBe(false);
      expect(serialized.includes("diag-r2.example.com")).toBe(false);
      expect(serialized.includes("Authorization")).toBe(false);
    }
  } finally {
    await stopPlaybackSession();
    setDiagnosticsSinkForTest(null);
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("stale MpvErrorEvent, MpvTracksEvent, MpvStateEvent, and MpvStatsEvent from older loadGeneration are ignored", async () => {
  const srvId = `test-stale-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-stale" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-stale",
        kind: "emby",
        name: "Stale Server",
        url: "https://stale-r1.example.com",
        userId: "u-stale",
        username: "staleuser",
        credentialId: credId,
      }),
    ).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-stale",
        MediaSources: [{ Id: "ms-stale" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      }),
    });

    const plan = await startPlaybackSession(
      { Id: "ep-stale", Name: "Stale Ep", Type: "Episode" },
      {
        targetSource: {
          sourceId: srvId,
          sourceName: "Stale Server",
          serverKind: "emby",
          userId: "u-stale",
        },
      },
    );
    expect(plan).not.toBeNull();
    const diagId = playbackDiagnosticId();

    // Bump loadGeneration to 2 via retry
    playerPosition.set(80);
    expect(retryCurrentPlaybackRoute()).toBe(true);
    expect(playerLoadGeneration()).toBe(2);

    // Stale error from generation 1 must be ignored (no recovery, no playerError)
    await handlePlaybackInterruption({
      diagnosticId: diagId,
      loadGeneration: 1,
      code: "playbackInterrupted",
      detail: "old connection reset",
    });
    expect(playerLoadGeneration()).toBe(2);
    expect(playerError()).toBeNull();
    expect(playerRecoveryState().phase).toBe("idle");

    // Stale state event from generation 1 must not overwrite position
    applyMpvState({
      diagnosticId: diagId,
      loadGeneration: 1,
      position: 5,
      duration: 1400,
      paused: false,
      eof: false,
      buffering: false,
      bufferPercent: 100,
      cacheDuration: 10,
      volume: 100,
      muted: false,
      speed: 1,
    });
    expect(playerPosition()).toBe(80);

    // Stale tracks event from generation 1 must not overwrite tracks
    playerSelectedAudioId.set(1);
    applyMpvTracks({
      diagnosticId: diagId,
      loadGeneration: 1,
      tracks: [
        { id: 9, type: "audio", title: "Old Track", selected: true, external: false },
      ],
    });
    expect(playerSelectedAudioId()).toBe(1);

    const frame = {
      diagnosticId: diagId, loadGeneration: 2, renderGeneration: 3, position: 98,
      duration: 1400, paused: false, eof: false, buffering: false, bufferPercent: 100,
      cacheDuration: 10, volume: 100, muted: false, speed: 1,
    };
    applyMpvState({ ...frame, internalHold: true });
    expect(playerInternalHold()).toBe(true);
    expect(playerPosition()).toBe(80);
    applyMpvState({ ...frame, renderGeneration: 2, internalHold: false });
    expect(playerInternalHold()).toBe(true);
    applyMpvState({ ...frame, position: 80.1, internalHold: false });
    expect(playerInternalHold()).toBe(false);
    expect(playerPosition()).toBe(80.1);

    // Stale stats event from generation 1 must be rejected
    const sampleW = 1920;
    const sampleH = 1080;
    expect(
      applyMpvStats({
        diagnosticId: diagId,
        loadGeneration: 1,
        videoCodec: "hevc",
        width: sampleW,
        height: sampleH,
        fps: 24,
        hwdec: "vaapi",
        droppedFrames: 0,
        audioCodec: "aac",
        cacheBytes: 1024,
      }),
    ).toBe(false);
    expect(playerStats()).toBeNull();
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("retryCurrentPlaybackRoute preserves paused=true and activeReporter while incrementing loadGeneration, and feedback confirms recovery", async () => {
  const srvId = `test-retry-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();

  let reporterCreated = 0;
  let reporterStopped = 0;

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-retry" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-retry",
        kind: "emby",
        name: "Retry Server",
        url: "https://retry-r1.example.com",
        userId: "u-retry",
        username: "retryuser",
        credentialId: credId,
      }),
    ).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-retry",
        MediaSources: [{ Id: "ms-retry" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => {
        reporterCreated += 1;
        return {
          start: async () => {},
          reportEvent: async () => {},
          dispose: () => {},
          stop: async () => {
            reporterStopped += 1;
          },
        };
      },
    });

    const plan = await startPlaybackSession(
      { Id: "ep-retry", Name: "Retry Ep", Type: "Episode" },
      {
        targetSource: {
          sourceId: srvId,
          sourceName: "Retry Server",
          serverKind: "emby",
          userId: "u-retry",
        },
      },
    );
    expect(plan).not.toBeNull();
    const diagId = playbackDiagnosticId();
    playerPosition.set(145);
    playerPaused.set(true);

    // Interruption while paused triggers retry-current with startPaused=true
    await handlePlaybackInterruption({
      diagnosticId: diagId,
      loadGeneration: 1,
      code: "playbackInterrupted",
      detail: "network drop",
    });

    expect(playerLoadGeneration()).toBe(2);
    expect(playerPlan()?.loadGeneration).toBe(2);
    expect(playerPlan()?.startPaused).toBe(true);
    expect(playerPlan()?.startSeconds).toBe(145);
    expect(playerRecoveryState().phase).toBe("retrying-current");
    expect(playerRecoveryNotice()).toBeNull();
    expect(reporterCreated).toBe(1);
    expect(reporterStopped).toBe(0);

    // Paused feedback on generation 2 confirms recovery without unpausing
    applyMpvState({
      diagnosticId: diagId,
      loadGeneration: 2,
      position: 145.4,
      duration: 1400,
      paused: true,
      playing: false,
      eof: false,
      buffering: false,
      bufferPercent: 100,
      cacheDuration: 15,
      volume: 100,
      muted: false,
      speed: 1,
    });
    expect(playerRecoveryState().phase).toBe("confirmed");
    expect(playerPaused()).toBe(true);
    expect(Boolean(playerRecoveryNotice())).toBe(true);

    // User seek cancels recovery state cleanly
    notePlayerSeek();
    expect(playerRecoveryState().phase).toBe("idle");
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("proxy-stream route failover updates upstream via updateUpstream or falls back to direct URL when updateUpstream fails", async () => {
  const srvId = `test-proxy-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  clearPreloadedNext();

  const updatedUpstreams: Array<{ streamId: string; url: string }> = [];
  const releasedStreams: Array<string | null | undefined> = [];
  let updateShouldSucceed = true;

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-proxy" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-proxy",
        kind: "emby",
        name: "Proxy Server",
        url: "https://proxy-r1.example.com",
        routes: [
          { id: "r1", name: "Route 1", url: "https://proxy-r1.example.com" },
          { id: "r2", name: "Route 2", url: "https://proxy-r2.example.com" },
          { id: "r3", name: "Route 3", url: "https://proxy-r3.example.com" },
        ],
        userId: "u-proxy",
        username: "proxyuser",
        credentialId: credId,
      }),
    ).toBe(true);
    setActiveRouteForServer(srvId, "r1");

    const nextEp = {
      Id: "ep-proxy-2",
      Name: "Proxy Ep 2",
      Type: "Episode",
    };

    // Preload next episode wrapped in a localhost proxy URL
    await prepareNextEpisodePreload(
      {
        kind: "emby",
        url: "https://proxy-r1.example.com",
        userId: "u-proxy",
        token: "tok-proxy",
        deviceId: "dev-1",
        deviceName: "Nexus",
      },
      nextEp,
      {
        sourceIdentity: {
          sourceId: srvId,
          sourceName: "Proxy Server",
          serverKind: "emby",
          userId: "u-proxy",
        },
        accountGeneration: 0,
        fromStart: true,
        fetchInfo: async () => ({
          PlaySessionId: "ps-proxy",
          MediaSources: [{ Id: "ms-proxy" }],
        }),
        fetchSegments: async () => [],
        onPlanResolved: (plan) => ({
          plan: {
            ...plan,
            streamUrl: "http://127.0.0.1:45678/stream/next-ep-proxy-2",
          },
          transportStreamId: "next-ep-proxy-2",
          upstreamUrl: plan.streamUrl,
        }),
      },
    );

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-proxy",
        MediaSources: [{ Id: "ms-proxy" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      }),
      probeRoute: async (_server, route) => ({
        route,
        ok: true,
        identityMismatch: false,
        metrics: {
          routeId: route.id,
          url: route.url,
          latencyMs: 15,
          verified: true,
          checkedAt: Date.now(),
          successCount: 1,
          failureCount: 0,
          consecutiveFailures: 0,
        },
      }),
      updateTransportUpstream: (streamId, url) => {
        updatedUpstreams.push({ streamId, url });
        return updateShouldSucceed;
      },
      releaseTransportStream: (streamId) => {
        if (streamId) releasedStreams.push(streamId);
      },
    });

    const plan = await startPlaybackSession(nextEp, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: "Proxy Server",
        serverKind: "emby",
        userId: "u-proxy",
      },
    });
    expect(plan).not.toBeNull();
    expect(plan?.streamUrl).toBe("http://127.0.0.1:45678/stream/next-ep-proxy-2");

    // 1. Failover to r2 with working updateUpstream keeps localhost proxy URL and updates real upstream
    const switch1 = await switchPlaybackRoute("r2", { reason: "manual" });
    expect(switch1.ok).toBe(true);
    expect(updatedUpstreams.length).toBe(1);
    expect(updatedUpstreams[0]?.streamId).toBe("next-ep-proxy-2");
    expect(updatedUpstreams[0]?.url.startsWith("https://proxy-r2.example.com")).toBe(true);
    expect(playerPlan()?.streamUrl).toBe("http://127.0.0.1:45678/stream/next-ep-proxy-2");
    expect(releasedStreams.length).toBe(0);

    // 2. Failover to r3 when updateUpstream fails releases proxy stream and falls back to direct r3 URL
    updateShouldSucceed = false;
    const switch2 = await switchPlaybackRoute("r3", { reason: "manual" });
    expect(switch2.ok).toBe(true);
    expect(releasedStreams).toEqual(["next-ep-proxy-2"]);
    expect(playerPlan()?.streamUrl.startsWith("https://proxy-r3.example.com")).toBe(true);
  } finally {
    await stopPlaybackSession();
    clearPreloadedNext();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("applyMpvStats records route throughput during active direct playback and skips paused samples", async () => {
  const srvId = `test-tp-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-tp" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "Throughput Server",
        url: "https://tp.example.com",
        routes: [{ id: "primary", name: "Primary", url: "https://tp.example.com" }],
        userId: "u-tp",
        username: "tp",
        credentialId: credId,
      }),
    ).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-tp",
        MediaSources: [{ Id: "ms-tp", Bitrate: 20_000_000, MediaStreams: [] }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      }),
    });

    const item = {
      Id: "item-tp",
      Name: "Throughput Movie",
      Type: "Movie",
      RunTimeTicks: 36_000_000_000,
      MediaSources: [{ Id: "ms-tp", Bitrate: 20_000_000, MediaStreams: [] }],
    };

    const plan = await startPlaybackSession(item, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: "Throughput Server",
        serverKind: "emby",
        userId: "u-tp",
      },
    });
    expect(plan).not.toBeNull();
    const diagId = playbackDiagnosticId();
    const loadGen = playerLoadGeneration();

    // Paused samples must not record throughput
    applyMpvState({
      diagnosticId: diagId,
      loadGeneration: loadGen,
      position: 10,
      duration: 3600,
      paused: true,
      eof: false,
      buffering: false,
      bufferPercent: 100,
      cacheDuration: 30,
      volume: 100,
      muted: false,
      speed: 1,
    });
    const sampleWidth = 3840;
    const sampleHeight = 2160;
    const statsBase = {
      diagnosticId: diagId,
      loadGeneration: loadGen,
      videoCodec: "hevc",
      width: sampleWidth,
      height: sampleHeight,
      fps: 24,
      hwdec: "vaapi",
      droppedFrames: 0,
      audioCodec: "eac3",
    };

    applyMpvStats({ ...statsBase, cacheBytes: 4 * 1024 * 1024 }, 1000);
    applyMpvStats({ ...statsBase, cacheBytes: 12 * 1024 * 1024 }, 2500);
    expect(getRouteMetrics(srvId, "primary")?.throughputMbps).toBeUndefined();

    // Resume playback and feed two stats samples 1s apart (+4 MiB cache growth + 20 Mbps media consumption)
    applyMpvState({
      diagnosticId: diagId,
      loadGeneration: loadGen,
      position: 10,
      duration: 3600,
      paused: false,
      eof: false,
      buffering: false,
      bufferPercent: 100,
      cacheDuration: 30,
      volume: 100,
      muted: false,
      speed: 1,
    });
    applyMpvStats({ ...statsBase, cacheBytes: 12 * 1024 * 1024 }, 3000);
    applyMpvState({
      diagnosticId: diagId,
      loadGeneration: loadGen,
      position: 11,
      duration: 3600,
      paused: false,
      eof: false,
      buffering: false,
      bufferPercent: 100,
      cacheDuration: 31,
      volume: 100,
      muted: false,
      speed: 1,
    });
    applyMpvStats({ ...statsBase, cacheBytes: 16 * 1024 * 1024 }, 4000);

    const sampled = getRouteMetrics(srvId, "primary")?.throughputMbps;
    expect(typeof sampled).toBe("number");
    expect((sampled ?? 0) > 40).toBe(true);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

function makeMpvState(overrides: Partial<{
  diagnosticId: number;
  loadGeneration: number;
  position: number;
  duration: number;
  paused: boolean;
  eof: boolean;
  buffering: boolean;
  bufferPercent: number;
  cacheDuration: number;
  volume: number;
  muted: boolean;
  speed: number;
}> = {}) {
  return {
    diagnosticId: playbackDiagnosticId(),
    loadGeneration: playerLoadGeneration(),
    position: 0,
    duration: 1000,
    paused: false,
    eof: false,
    buffering: false,
    bufferPercent: 100,
    cacheDuration: 20,
    volume: 100,
    muted: false,
    speed: 1,
    ...overrides,
  };
}

test("V12 account invalidation disposes the old reporter and freezes task-bound snapshots", async () => {
  const srvId = `test-v12-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  let disposeCount = 0;
  let reporterDisposed = false;
  let stopCount = 0;
  let stopSnapshot: ReporterStateSnapshot | undefined;
  let getSnapshot: (() => ReporterStateSnapshot) | null = null;

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v12" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V12 Server",
        url: "https://v12.example.com",
        userId: "u-v12",
        username: "v12",
        credentialId: credId,
      }),
    ).toBe(true);
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-v12",
        MediaSources: [{ Id: "ms-v12" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: (_session, _plan, snapshot) => {
        getSnapshot = snapshot;
        reporterDisposed = false;
        return {
          start: async () => {},
          reportEvent: async () => {},
          stop: async (snapshotArg) => {
            stopCount += 1;
            stopSnapshot = snapshotArg;
          },
          dispose: () => {
            if (!reporterDisposed) {
              reporterDisposed = true;
              disposeCount += 1;
            }
          },
        };
      },
    });
    const targetSource = {
      sourceId: srvId,
      sourceName: "V12 Server",
      serverKind: "emby" as const,
      userId: "u-v12",
    };
    const plan = await startPlaybackSession(
      { Id: "m-v12", Name: "V12 Movie", Type: "Movie" },
      { fromStart: true, targetSource },
    );
    expect(plan).not.toBeNull();
    applyMpvState(makeMpvState({ position: 5 }));
    playerPosition.set(5);
    expect(getSnapshot).not.toBeNull();
    expect(getSnapshot!().positionSeconds).toBe(5);

    invalidateAccountGeneration(srvId, "u-v12");
    await stopPlaybackSession();
    expect(disposeCount).toBe(1);
    expect(stopCount).toBe(0);

    // Even if later state changes, the stale task snapshot stays frozen on the old task.
    playerPosition.set(321);
    expect(getSnapshot!().positionSeconds).toBe(5);

    // A live account still sends the final stopped request with the fixed snapshot.
    await startPlaybackSession(
      { Id: "m-v12-2", Name: "V12 Movie 2", Type: "Movie" },
      { fromStart: true, targetSource },
    );
    applyMpvState(makeMpvState({ position: 42 }));
    playerPosition.set(42);
    await stopPlaybackSession();
    expect(stopCount).toBe(1);
    expect(stopSnapshot?.positionSeconds).toBe(42);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V13 route switch reuses the logical reporter and sends subsequent progress/stopped to the new route", async () => {
  const srvAId = `test-v13-a-${crypto.randomUUID()}`;
  const srvBId = `test-v13-b-${crypto.randomUUID()}`;
  const credA = crypto.randomUUID();
  const credB = crypto.randomUUID();
  const userA = `u-v13-a-${crypto.randomUUID()}`;
  const userB = `u-v13-b-${crypto.randomUUID()}`;
  resetRouteRuntimeState();
  resetAccountGenerations();
  const requests: Array<{ url: string; body?: string }> = [];
  let resolveStartSeen: (() => void) | undefined;
  const startSeen = new Promise<void>((resolve) => {
    resolveStartSeen = resolve;
  });
  const fakeFetch: FetchLike = async (url, init) => {
    requests.push({
      url: String(url),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (String(url).endsWith("/Sessions/Playing")) resolveStartSeen?.();
    return { ok: true, status: 204 } as Response;
  };

  try {
    expect(saveCredential(credA, { type: "token", token: "tok-a" })).toBe(true);
    expect(saveCredential(credB, { type: "token", token: "tok-b" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvAId,
        externalId: `ext-v13-a-${crypto.randomUUID()}`,
        kind: "emby",
        name: "Server A",
        url: "http://10.0.0.1:8096",
        userId: userA,
        username: "alice",
        credentialId: credA,
      }),
    ).toBe(true);
    expect(
      saveMediaServer({
        id: srvBId,
        externalId: `ext-v13-b-${crypto.randomUUID()}`,
        kind: "emby",
        name: "Server B",
        url: "https://route1.example.com",
        routes: [
          { id: "r1", name: "Route 1", url: "https://route1.example.com" },
          { id: "r2", name: "Route 2", url: "https://route2.example.com" },
        ],
        userId: userB,
        username: "bob",
        credentialId: credB,
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srvAId })).toBe(true);
    setActiveRouteForServer(srvBId, "r1");
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-v13",
        MediaSources: [{ Id: "ms-v13" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: (session, plan, getSnapshot, options) =>
        realCreatePlaybackReporter(session, plan, getSnapshot, {
          ...options,
          fetcher: fakeFetch,
        }),
      probeRoute: async (_server, route) => ({
        route,
        ok: true,
        identityMismatch: false,
        metrics: {
          routeId: route.id,
          url: route.url,
          latencyMs: 10,
          verified: true,
          checkedAt: Date.now(),
          successCount: 1,
          failureCount: 0,
          consecutiveFailures: 0,
        },
      }),
    });
    const targetSource = {
      sourceId: srvBId,
      sourceName: "Server B",
      serverKind: "emby" as const,
      userId: userB,
    };
    const plan = await startPlaybackSession(
      { Id: "ep-v13", Name: "V13 Episode", Type: "Episode" },
      { fromStart: true, targetSource },
    );
    expect(plan).not.toBeNull();
    applyMpvState(makeMpvState({ position: 10, duration: 1000 }));
    await startSeen;

    const switched = await switchPlaybackRoute("r2", { reason: "manual" });
    expect(switched.ok).toBe(true);
    applyMpvState(makeMpvState({ position: 20, paused: true, loadGeneration: 2 }));
    await stopPlaybackSession();

    const startUrls = requests.filter((r) => r.url.endsWith("/Sessions/Playing"));
    expect(startUrls.length).toBe(1);
    expect(startUrls[0]?.url.startsWith("https://route1.example.com")).toBe(true);

    const progressUrls = requests.filter((r) => r.url.endsWith("/Progress"));
    expect(progressUrls.length).toBe(1);
    expect(progressUrls[0]?.url.startsWith("https://route2.example.com")).toBe(true);
    expect(JSON.parse(progressUrls[0]?.body ?? "{}").EventName).toBe("Pause");

    const stoppedUrls = requests.filter((r) => r.url.endsWith("/Stopped"));
    expect(stoppedUrls.length).toBe(1);
    expect(stoppedUrls[0]?.url.startsWith("https://route2.example.com")).toBe(true);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    deleteCredential(credA);
    deleteCredential(credB);
    cleanupTestSources([srvAId, srvBId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V15 confirmed pause transitions report Pause/Unpause once regardless of UI desired state", async () => {
  const srvId = `test-v15-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  const events: string[] = [];

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v15" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V15 Server",
        url: "https://v15.example.com",
        userId: "u-v15",
        username: "v15",
        credentialId: credId,
      }),
    ).toBe(true);
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-v15",
        MediaSources: [{ Id: "ms-v15" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async (eventName) => {
          events.push(eventName);
        },
        stop: async () => {},
        dispose: () => {},
      }),
    });
    const plan = await startPlaybackSession(
      { Id: "m-v15", Name: "V15 Movie", Type: "Movie" },
      {
        fromStart: true,
        targetSource: {
          sourceId: srvId,
          sourceName: "V15 Server",
          serverKind: "emby",
          userId: "u-v15",
        },
      },
    );
    expect(plan).not.toBeNull();
    applyMpvState(makeMpvState({ position: 1, paused: false }));
    expect(playerConfirmedPaused()).toBe(false);
    expect(events).toEqual([]);

    // UI sets desired paused first; the native confirmation must still emit Pause.
    playerPaused.set(true);
    applyMpvState(makeMpvState({ position: 2, paused: true }));
    expect(playerConfirmedPaused()).toBe(true);
    expect(events).toEqual(["Pause"]);

    // Duplicate native pause confirmations do not duplicate the event.
    applyMpvState(makeMpvState({ position: 3, paused: true }));
    expect(events).toEqual(["Pause"]);

    // Native resume emits Unpause exactly once.
    applyMpvState(makeMpvState({ position: 4, paused: false }));
    expect(events).toEqual(["Pause", "Unpause"]);
    applyMpvState(makeMpvState({ position: 5, paused: false }));
    expect(events).toEqual(["Pause", "Unpause"]);

    // Native-only pause (system/external mpv) also triggers Pause.
    applyMpvState(makeMpvState({ position: 6, paused: true }));
    expect(events).toEqual(["Pause", "Unpause", "Pause"]);
    expect(playerConfirmedPaused()).toBe(true);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V16 retry, route switch, and link refresh remap confirmed audio/subtitle intents by stream index", async () => {
  const srvId = `test-v16-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  const baseStreams = [
    { Index: 0, Type: "Video", Codec: "hevc" },
    { Index: 1, Type: "Audio", Language: "jpn", DisplayTitle: "Japanese", IsDefault: true },
    { Index: 2, Type: "Audio", Language: "eng", DisplayTitle: "English", IsDefault: false },
    { Index: 3, Type: "Subtitle", Codec: "ass", Language: "zh", DisplayTitle: "Chinese", IsDefault: true },
    { Index: 4, Type: "Subtitle", Codec: "srt", Language: "eng", DisplayTitle: "English SDH", IsExternal: true },
  ];
  const reorderedStreams = [
    { Index: 0, Type: "Video", Codec: "hevc" },
    { Index: 2, Type: "Audio", Language: "eng", DisplayTitle: "English", IsDefault: true },
    { Index: 1, Type: "Audio", Language: "jpn", DisplayTitle: "Japanese", IsDefault: false },
    { Index: 3, Type: "Subtitle", Codec: "ass", Language: "zh", DisplayTitle: "Chinese", IsDefault: true },
    { Index: 4, Type: "Subtitle", Codec: "srt", Language: "eng", DisplayTitle: "English SDH", IsExternal: true },
  ];
  let playbackInfoCalls = 0;

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v16" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V16 Server",
        url: "https://v16-r1.example.com",
        routes: [
          { id: "r1", name: "Route 1", url: "https://v16-r1.example.com" },
          { id: "r2", name: "Route 2", url: "https://v16-r2.example.com" },
        ],
        userId: "u-v16",
        username: "v16",
        credentialId: credId,
      }),
    ).toBe(true);
    setActiveRouteForServer(srvId, "r1");
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => {
        playbackInfoCalls += 1;
        return {
          PlaySessionId: "ps-v16",
          MediaSources: [
            {
              Id: "ms-v16",
              MediaStreams: playbackInfoCalls > 1 ? reorderedStreams : baseStreams,
            },
          ],
        };
      },
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        stop: async () => {},
        dispose: () => {},
      }),
      probeRoute: async (_server, route) => ({
        route,
        ok: true,
        identityMismatch: false,
        metrics: {
          routeId: route.id,
          url: route.url,
          latencyMs: 10,
          verified: true,
          checkedAt: Date.now(),
          successCount: 1,
          failureCount: 0,
          consecutiveFailures: 0,
        },
      }),
    });
    const targetSource = {
      sourceId: srvId,
      sourceName: "V16 Server",
      serverKind: "emby" as const,
      userId: "u-v16",
    };
    const plan = await startPlaybackSession(
      { Id: "ep-v16", Name: "V16 Episode", Type: "Episode" },
      { fromStart: true, targetSource },
    );
    expect(plan).not.toBeNull();

    const embeddedLiveTracks: MpvTrackItem[] = [
      { id: 1, type: "audio", title: "Japanese", lang: "jpn", selected: false, external: false },
      { id: 2, type: "audio", title: "English", lang: "eng", selected: true, external: false },
      { id: 1, type: "sub", title: "Chinese", lang: "zh", selected: true, external: false },
      { id: 2, type: "sub", title: "English SDH", lang: "eng", selected: false, external: true },
    ];
    applyMpvTracks(embeddedLiveTracks);
    expect(retryCurrentPlaybackRoute()).toBe(true);
    expect(playerPlan()?.initialAudioEmbyIndex).toBe(2);
    expect(playerPlan()?.initialAudioMpvId).toBe(2);
    expect(playerPlan()?.initialSubtitleEmbyIndex).toBe(3);
    expect(playerPlan()?.initialSubtitleMpvId).toBe("1");

    // Rebuild confirmed mapping after retry, then switch route and verify same remap.
    applyMpvTracks(embeddedLiveTracks);
    const switched = await switchPlaybackRoute("r2", { reason: "manual" });
    expect(switched.ok).toBe(true);
    expect(playerPlan()?.initialAudioEmbyIndex).toBe(2);
    expect(playerPlan()?.initialAudioMpvId).toBe(2);
    expect(playerPlan()?.initialSubtitleEmbyIndex).toBe(3);
    expect(playerPlan()?.initialSubtitleMpvId).toBe("1");

    // Choose external subtitle, then refresh link whose stream order changed:
    // embyIndex 2 now maps to mpv id 1 instead of 2.
    applyMpvTracks([
      { id: 1, type: "audio", title: "Japanese", lang: "jpn", selected: false, external: false },
      { id: 2, type: "audio", title: "English", lang: "eng", selected: true, external: false },
      { id: 1, type: "sub", title: "Chinese", lang: "zh", selected: false, external: false },
      { id: 2, type: "sub", title: "English SDH", lang: "eng", selected: true, external: true },
    ]);
    const refreshed = await refreshTemporaryPlaybackLink();
    expect(refreshed).toBe(true);
    expect(playerPlan()?.initialAudioEmbyIndex).toBe(2);
    expect(playerPlan()?.initialAudioMpvId).toBe(1);
    expect(playerPlan()?.initialSubtitleEmbyIndex).toBe(4);
    expect(playerPlan()?.initialSubtitleMpvId).toBe("no");
    expect(playerPlan()?.externalSubtitles.find((sub) => sub.embyIndex === 4)?.select).toBe(true);
    expect(playerPlan()?.externalSubtitles.find((sub) => sub.embyIndex === 4)?.url).toContain(
      "/Subtitles/4/Stream",
    );

    // Turn subtitles off via confirmed native state and retry: off intent must survive.
    applyMpvTracks([
      { id: 1, type: "audio", title: "English", lang: "eng", selected: true, external: false },
      { id: 2, type: "audio", title: "Japanese", lang: "jpn", selected: false, external: false },
      { id: 1, type: "sub", title: "Chinese", lang: "zh", selected: false, external: false },
      { id: 2, type: "sub", title: "English SDH", lang: "eng", selected: false, external: true },
    ]);
    expect(playerSelectedSubId()).toBe("no");
    expect(retryCurrentPlaybackRoute()).toBe(true);
    expect(playerPlan()?.initialSubtitleMpvId).toBe("no");
    expect(playerPlan()?.initialSubtitleEmbyIndex).toBeNull();
    expect(playerPlan()?.externalSubtitles.every((sub) => !sub.select)).toBe(true);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V17 prepare failures keep the original target and retry with a valid version or show account guidance", async () => {
  const srvId = `test-v17-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  const fetchedSources: Array<string | undefined> = [];

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v17" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V17 Server",
        url: "https://v17.example.com",
        userId: "u-v17",
        username: "v17",
        credentialId: credId,
      }),
    ).toBe(true);
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (_session, _itemId, options) => {
        fetchedSources.push(options?.mediaSourceId);
        return {
          PlaySessionId: "ps-v17",
          MediaSources: [{ Id: "ms-a" }, { Id: "ms-b" }],
        };
      },
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        stop: async () => {},
        dispose: () => {},
      }),
    });
    const targetSource = {
      sourceId: srvId,
      sourceName: "V17 Server",
      serverKind: "emby" as const,
      userId: "u-v17",
    };
    const item = { Id: "m-v17", Name: "V17 Movie", Type: "Movie" as const };

    // Version disappeared during preparation -> retry re-resolves with an available version.
    const unavailable = await startPlaybackSession(item, {
      sourceId: "ms-gone",
      fromStart: true,
      targetSource,
    });
    expect(unavailable).toBeNull();
    expect(playerPrepareFailure()?.kind).toBe("source-unavailable");
    expect(playerPrepareFailure()?.retryable).toBe(true);
    expect(playerSourceUnavailable()?.availableSourceIds).toEqual(["ms-a", "ms-b"]);
    expect(Boolean(playerError())).toBe(true);

    const retried = await retryPreparedPlayback();
    expect(retried).toBe(true);
    expect(fetchedSources).toEqual(["ms-gone", "ms-a"]);
    expect(playerPlan()?.mediaSourceId).toBe("ms-a");
    expect(playerPrepareFailure()).toBeNull();

    await stopPlaybackSession();
    fetchedSources.length = 0;

    // Account session invalid during preparation -> explicit reconnect guidance, no dead retry.
    deleteCredential(credId);
    const accountFailed = await startPlaybackSession(item, { fromStart: true, targetSource });
    expect(accountFailed).toBeNull();
    expect(playerPrepareFailure()?.kind).toBe("account");
    expect(playerPrepareFailure()?.retryable).toBe(false);
    expect(playerError()).toBe(t("emby.sessionExpired"));
    expect(await retryPreparedPlayback()).toBe(false);
    expect(fetchedSources.length).toBe(0);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V18 cancelling during preload handoff releases the consumed preload stream exactly once", async () => {
  const srvId = `test-v18-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  let releaseOldStop: (() => void) | undefined;
  const oldStopPromise = new Promise<void>((resolve) => {
    releaseOldStop = resolve;
  });
  const releasedStreams: string[] = [];

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v18" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V18 Server",
        url: "https://v18.example.com",
        userId: "u-v18",
        username: "v18",
        credentialId: credId,
      }),
    ).toBe(true);
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (_session, itemId) => ({
        PlaySessionId: `ps-${itemId}`,
        MediaSources: [{ Id: `ms-${itemId}` }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        stop: () => oldStopPromise,
        dispose: () => {},
      }),
      releaseTransportStream: (streamId) => {
        if (streamId) releasedStreams.push(streamId);
      },
    });
    const targetSource = {
      sourceId: srvId,
      sourceName: "V18 Server",
      serverKind: "emby" as const,
      userId: "u-v18",
    };
    const ep1 = { Id: "ep-v18-1", Name: "Ep 1", Type: "Episode" as const };
    const ep2 = { Id: "ep-v18-2", Name: "Ep 2", Type: "Episode" as const };
    const plan1 = await startPlaybackSession(ep1, { fromStart: true, targetSource });
    expect(plan1).not.toBeNull();

    const preloaded = await prepareNextEpisodePreload(
      {
        kind: "emby",
        url: "https://v18.example.com",
        userId: "u-v18",
        token: "tok-v18",
        deviceId: "dev-1",
        deviceName: "Nexus",
      },
      ep2,
      {
        sourceIdentity: targetSource,
        accountGeneration: 0,
        fromStart: true,
        fetchInfo: async () => ({
          PlaySessionId: "ps-ep-v18-2",
          MediaSources: [{ Id: "ms-ep-v18-2" }],
        }),
        fetchSegments: async () => [],
        onPlanResolved: (plan) => ({
          plan: { ...plan, streamUrl: "http://127.0.0.1:9000/stream/v18" },
          transportStreamId: "pre-v18-stream",
          upstreamUrl: plan.streamUrl,
        }),
      },
    );
    expect(preloaded?.transportStreamId).toBe("pre-v18-stream");

    // Starting the next episode consumes the preload, then waits for old session stop.
    const pendingNext = startPlaybackSession(ep2, { fromStart: true, targetSource });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Cancel while the old stop is still pending (simulates exit/reselect/account switch).
    const cancelled = stopPlaybackSession();
    releaseOldStop?.();
    await cancelled;
    await pendingNext;

    expect(releasedStreams).toEqual(["pre-v18-stream"]);
    expect(preloadedNextState()).toBeNull();
    expect(getActivePlaybackTask()).toBeNull();
  } finally {
    releaseOldStop?.();
    await stopPlaybackSession();
    resetPrefetchPauseState();
    clearPreloadedNext();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V19 buffering pauses next-episode prefetch persistently and only resumes after cache stabilizes", async () => {
  const srvId = `test-v19-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  resetPrefetchPauseState();
  let prepareCalls = 0;

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v19" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V19 Server",
        url: "https://v19.example.com",
        userId: "u-v19",
        username: "v19",
        credentialId: credId,
      }),
    ).toBe(true);
    const ep1 = {
      Id: "ep-v19-1",
      Name: "Ep 1",
      Type: "Episode" as const,
      SeriesId: "series-v19",
      SeriesName: "V19 Series",
      ParentIndexNumber: 1,
      IndexNumber: 1,
      RunTimeTicks: 14_400_000_000,
    };
    const ep2 = {
      Id: "ep-v19-2",
      Name: "Ep 2",
      Type: "Episode" as const,
      SeriesId: "series-v19",
      SeriesName: "V19 Series",
      ParentIndexNumber: 1,
      IndexNumber: 2,
      RunTimeTicks: 14_400_000_000,
    };
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (_session, itemId) => ({
        PlaySessionId: `ps-${itemId}`,
        MediaSources: [{ Id: `ms-${itemId}` }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [ep1, ep2],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        stop: async () => {},
        dispose: () => {},
      }),
      prepareNextEpisodePreload: async () => {
        prepareCalls += 1;
        return null;
      },
    });
    const plan = await startPlaybackSession(ep1, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: "V19 Server",
        serverKind: "emby",
        userId: "u-v19",
      },
    });
    expect(plan).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(playerNextEpisode()?.Id).toBe("ep-v19-2");

    // Within the trigger window with healthy cache -> preload starts once.
    applyMpvState(makeMpvState({ position: 1350, duration: 1440, cacheDuration: 20 }), 500);
    expect(prepareCalls).toBe(1);

    // Sustained buffering holds the pause state and suppresses repeated registrations.
    applyMpvState(makeMpvState({ position: 1355, duration: 1440, buffering: true, cacheDuration: 1 }), 1000);
    expect(prefetchPauseActive()).toBe(true);
    expect(prepareCalls).toBe(1);
    applyMpvState(makeMpvState({ position: 1356, duration: 1440, buffering: true, cacheDuration: 1 }), 1200);
    expect(prepareCalls).toBe(1);

    // Low cache / backoff window still blocks resume.
    applyMpvState(makeMpvState({ position: 1357, duration: 1440, buffering: false, cacheDuration: 4 }), 3000);
    expect(prefetchPauseActive()).toBe(true);
    expect(prepareCalls).toBe(1);
    applyMpvState(makeMpvState({ position: 1358, duration: 1440, buffering: false, cacheDuration: 8 }), 2000);
    expect(prefetchPauseActive()).toBe(true);
    expect(prepareCalls).toBe(1);

    // Stable cache past backoff releases and allows one fresh prefetch.
    applyMpvState(makeMpvState({ position: 1360, duration: 1440, buffering: false, cacheDuration: 8 }), 3000);
    expect(prefetchPauseActive()).toBe(false);
    expect(prepareCalls).toBe(2);
  } finally {
    await stopPlaybackSession();
    resetPrefetchPauseState();
    clearPreloadedNext();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V22 manual audio/subtitle changes are remembered across automatically played next episodes", async () => {
  const srvId = `test-v22-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  clearSeriesTrackMemory();

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v22" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V22 Server",
        url: "https://v22.example.com",
        userId: "u-v22",
        username: "v22",
        credentialId: credId,
      }),
    ).toBe(true);
    const ep1 = {
      Id: "ep-v22-1",
      Name: "Ep 1",
      Type: "Episode" as const,
      SeriesId: "series-v22",
      SeriesName: "V22 Series",
      ParentIndexNumber: 1,
      IndexNumber: 1,
      RunTimeTicks: 14_400_000_000,
      UserData: { Played: true, PlaybackPositionTicks: 0 },
    };
    const ep2 = {
      Id: "ep-v22-2",
      Name: "Ep 2",
      Type: "Episode" as const,
      SeriesId: "series-v22",
      SeriesName: "V22 Series",
      ParentIndexNumber: 1,
      IndexNumber: 2,
      RunTimeTicks: 14_400_000_000,
      UserData: { Played: false, PlaybackPositionTicks: 0 },
    };
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (_session, itemId) => ({
        PlaySessionId: `ps-${itemId}`,
        MediaSources: [
          {
            Id: `ms-${itemId}`,
            MediaStreams:
              itemId === "ep-v22-1"
                ? [
                    { Index: 1, Type: "Audio", Language: "eng", DisplayTitle: "English", IsDefault: true },
                    { Index: 2, Type: "Audio", Language: "jpn", DisplayTitle: "Japanese", IsDefault: false },
                    { Index: 3, Type: "Subtitle", Codec: "ass", Language: "zh", DisplayTitle: "Chinese", IsDefault: true },
                  ]
                : [
                    { Index: 5, Type: "Audio", Language: "jpn", DisplayTitle: "Japanese", IsDefault: false },
                    { Index: 6, Type: "Audio", Language: "eng", DisplayTitle: "English", IsDefault: false },
                    { Index: 7, Type: "Subtitle", Codec: "ass", Language: "zh", DisplayTitle: "Chinese", IsDefault: true },
                  ],
          },
        ],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [ep1, ep2],
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        stop: async () => {},
        dispose: () => {},
      }),
    });
    const targetSource = {
      sourceId: srvId,
      sourceName: "V22 Server",
      serverKind: "emby" as const,
      userId: "u-v22",
    };
    const plan1 = await startPlaybackSession(ep1, { fromStart: true, targetSource });
    expect(plan1).not.toBeNull();
    expect(plan1?.initialAudioEmbyIndex).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(playerNextEpisode()?.Id).toBe("ep-v22-2");

    applyMpvTracks([
      { id: 1, type: "audio", title: "English", lang: "eng", selected: false, external: false },
      { id: 2, type: "audio", title: "Japanese", lang: "jpn", selected: true, external: false },
      { id: 1, type: "sub", title: "Chinese", lang: "zh", selected: true, external: false },
    ]);
    selectPlayerAudioTrack(2);
    selectPlayerSubtitleTrack("no");

    await playNextEpisodeNow();
    expect(playerCurrentItem()?.Id).toBe("ep-v22-2");
    expect(playerPlan()?.initialAudioEmbyIndex).toBe(5);
    expect(playerPlan()?.initialAudioMpvId).toBe(1);
    expect(playerPlan()?.initialSubtitleMpvId).toBe("no");
    expect(playerPlan()?.initialSubtitleEmbyIndex).toBeNull();
    expect(playerSelectedAudioId()).toBe(1);
    expect(playerSelectedSubId()).toBe("no");
  } finally {
    await stopPlaybackSession();
    clearSeriesTrackMemory();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V15 confirmed pause also routes tracker scrobble through the active task source identity", async () => {
  const srvId = `test-v15-tracker-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  const prevTrakt = SecretStore.getSecret("tracker:trakt:access");
  const originalFetch = globalThis.fetch;
  const scrobbleUrls: string[] = [];

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-v15t" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "V15 Tracker Server",
        url: "https://v15t.example.com",
        userId: "u-v15t",
        username: "v15t",
        credentialId: credId,
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);
    hydrateTrackerPreferences({
      autoSyncEnabled: true,
      autoSyncThresholdPercent: 85,
      bindings: {},
      retryQueue: [],
    });
    hydrateTrackerSourceState(srvId);
    updateTrackerAccountConfig("trakt", { enabled: true, clientId: "trakt-cid" });
    saveTrackerTokens("trakt", { accessToken: "{{SECRET_v15trakt}}" });
    expect(
      bindTrackerRemoteId("m-v15t", "trakt", "movie:991", {
        sourceId: srvId,
        userId: "u-v15t",
      }),
    ).toBe(true);

    globalThis.fetch = (async (url: string | URL | Request) => {
      scrobbleUrls.push(String(url));
      return new Response(JSON.stringify({ action: "pause" }), { status: 201 });
    }) as typeof fetch;

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-v15t",
        MediaSources: [{ Id: "ms-v15t" }],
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
    const plan = await startPlaybackSession(
      { Id: "m-v15t", Name: "V15 Tracker Movie", Type: "Movie" },
      {
        fromStart: true,
        targetSource: {
          sourceId: srvId,
          sourceName: "V15 Tracker Server",
          serverKind: "emby",
          userId: "u-v15t",
        },
      },
    );
    expect(plan).not.toBeNull();
    applyMpvState(makeMpvState({ position: 10, duration: 100 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    scrobbleUrls.length = 0;

    playerPaused.set(true);
    applyMpvState(makeMpvState({ position: 11, duration: 100, paused: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scrobbleUrls.filter((url) => url.endsWith("/scrobble/pause")).length).toBe(1);

    // Duplicate confirmation does not emit another tracker pause.
    applyMpvState(makeMpvState({ position: 12, duration: 100, paused: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scrobbleUrls.filter((url) => url.endsWith("/scrobble/pause")).length).toBe(1);

    applyMpvState(makeMpvState({ position: 13, duration: 100, paused: false }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(scrobbleUrls.filter((url) => url.endsWith("/scrobble/start")).length).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    persistActiveSourceRef(null);
    hydrateTrackerSourceState(null);
    hydrateTrackerPreferences(null);
    if (prevTrakt) SecretStore.setSecret("tracker:trakt:access", prevTrakt);
    else SecretStore.deleteSecret("tracker:trakt:access");
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});

test("V12/V14 delayed reporter start does not cancel the queued final stop when teardown runs first", async () => {
  const srvId = `test-v12-late-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  let releaseStart: (() => void) | undefined;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let disposeCount = 0;
  const stopSnapshots: Array<ReporterStateSnapshot | undefined> = [];

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-late" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: `ext-${srvId}`,
        kind: "emby",
        name: "Late Start Server",
        url: "https://late.example.com",
        userId: "u-late",
        username: "late",
        credentialId: credId,
      }),
    ).toBe(true);
    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async () => ({
        PlaySessionId: "ps-late",
        MediaSources: [{ Id: "ms-late" }],
      }),
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => [],
      createPlaybackReporter: () => ({
        start: () => startGate,
        reportEvent: async () => {},
        stop: async (snapshot) => {
          stopSnapshots.push(snapshot);
        },
        dispose: () => {
          disposeCount += 1;
        },
      }),
    });
    const plan = await startPlaybackSession(
      { Id: "m-late", Name: "Late Movie", Type: "Movie" },
      {
        fromStart: true,
        targetSource: {
          sourceId: srvId,
          sourceName: "Late Start Server",
          serverKind: "emby",
          userId: "u-late",
        },
      },
    );
    expect(plan).not.toBeNull();
    applyMpvState(makeMpvState({ position: 7 }));
    const stopping = stopPlaybackSession();
    releaseStart?.();
    await stopping;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(disposeCount).toBe(0);
    expect(stopSnapshots.length).toBe(1);
    expect(stopSnapshots[0]?.positionSeconds).toBe(7);
  } finally {
    releaseStart?.();
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    cleanupTestSources([srvId]);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});
