import { expect, test } from "nsh/test";
import { DeviceInfo, StateStore } from "nexus-native";
import {
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import { setDiagnosticsSinkForTest } from "../../lib/diagnostics";
import {
  PlaybackSourceUnavailableError,
  resolvePlaybackPlan,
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
  activeVisibleSkipSegment,
  applyMpvState,
  applyMpvStats,
  applyMpvTracks,
  clearOsdHideTimer,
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
  playbackDiagnosticId,
  playerActiveSource,
  playerDismissedSkipKey,
  playerError,
  playerLoadGeneration,
  playerInternalHold,
  playerOsdVisible,
  playerPaused,
  playerPlan,
  playerPointerInOsd,
  playerPosition,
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
  resolvePlayerShortcut,
  retryCurrentPlaybackRoute,
  rewritePlanForRoute,
  setActivePlayerPopover,
  setOsdFocus,
  setPlaybackStoreDepsForTest,
  setPointerInOsd,
  startPlaybackSession,
  stopPlaybackSession,
  switchPlaybackRoute,
} from "./store";
import { clearPreloadedNext, prepareNextEpisodePreload } from "./preload";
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

    expect((infoEv?.context as Record<string, unknown>).sourceId).toBe(srvId);
    expect((infoEv?.context as Record<string, unknown>).serverKind).toBe("jellyfin");
    expect((infoEv?.context as Record<string, unknown>).mediaSourceId).toBe("ms-diag-1");
    expect((infoEv?.context as Record<string, unknown>).loadGeneration).toBe(1);

    expect((routeSwitchEv?.context as Record<string, unknown>).sourceId).toBe(srvId);
    expect((routeSwitchEv?.context as Record<string, unknown>).serverKind).toBe("jellyfin");
    expect((routeSwitchEv?.context as Record<string, unknown>).loadGeneration).toBe(2);

    expect((unavailableEv?.context as Record<string, unknown>).mediaSourceId).toBe("ms-missing");
    expect((resolveFailedEv?.context as Record<string, unknown>).sourceId).toBe("missing-src");
    expect((resolveFailedEv?.context as Record<string, unknown>).serverKind).toBe("emby");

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
