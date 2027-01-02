import { expect, test } from "nsh/test";
import { t } from "nsh/i18n";
import {
  PlaylistPermissionError,
  type MusicAlbum,
  type MusicPlaylist,
  type MusicTrack,
} from "../../lib/mediabrowser/music";
import type { MediaSessionAuth } from "../../lib/mediabrowser/media";
import type { EmbyServerConfig } from "../../lib/emby/types";
import type { MediaLibraryView } from "../../lib/mediabrowser/types";
import {
  createDefaultAudioEngineState,
  parseAudioEngineLoadReply,
  parseAudioEngineState,
} from "./audioEngine";
import {
  activeMusicDetail,
  addTrackToPlaylistAction,
  albums,
  audioQualityLabel,
  closeMusicPlaylistPicker,
  createPlaylistAction,
  currentTrack,
  cycleRepeatMode,
  durationSeconds,
  ensurePlaylistsLoaded,
  evictMusicSourceCache,
  failedMusicDiscoverySources,
  favoriteTracks,
  getCachedMusicTrackForTest,
  hasAnyMusicLibrary,
  loadAllMusicBrowseTracks,
  loadMoreMusicBrowse,
  localizeMusicError,
  musicBrowseError,
  musicBrowseHasMore,
  musicBrowseSnapshot,
  musicBrowseStale,
  musicDetailError,
  musicDiscoveryStates,
  musicFilteredPlaylists,
  musicPlaylistPicker,
  musicServers,
  musicTrackCacheSizeForTest,
  notifyVideoPlaybackStopped,
  notifyVideoPlaybackStarting,
  openAlbumDetail,
  openMusicPlaylistPicker,
  playbackError,
  playbackErrorInfo,
  playbackStatus,
  playlists,
  playlistReadOnlyByServer,
  playAlbumAt,
  pollMusicEngineOnce,
  positionSeconds,
  queueEntries,
  refreshMusicBrowse,
  refreshMusicDiscovery,
  refreshMusicDiscoveryAndSync,
  repeatMode,
  resetMusicStoreForTest,
  retryMusicDiscoveryForSource,
  retryMusicPlaylistPicker,
  selectMusicServer,
  selectedMusicServerId,
  selectedMusicViewId,
  setMusicFilterQuery,
  setMusicStoreDepsForTest,
  setMusicStoreEngineForTest,
  setMusicSubTab,
  skipNext,
  skipPrevious,
  stopMusicSession,
  submitAddToMusicPlaylist,
  syncMusicToActiveServer,
  togglePlayPause,
  toggleTrackFavorite,
  tracks,
  type MusicStoreDeps,
} from "./store";
import { buildMusicSystemMediaSnapshot } from "../player/systemMedia";
import type { AudioEngine, AudioEngineLoadArgs, AudioEngineState, MusicQueueItem } from "./types";

const SESSION: MediaSessionAuth = {
  kind: "jellyfin",
  url: "https://music.example.com/",
  userId: "u-1",
  token: "token-1",
  deviceId: "dev-1",
  deviceName: "Nexus",
};

const SERVER_A: EmbyServerConfig = {
  id: "srv-1",
  name: "Music Server",
  url: "https://music.example.com",
  userId: "u-1",
  username: "alice",
};

function makeTrack(id: string, overrides: Partial<MusicTrack> = {}): MusicTrack {
  return {
    Id: id,
    Name: `Track ${id}`,
    Type: "Audio",
    RunTimeTicks: 180 * 10_000_000,
    Artists: ["Artist A"],
    AlbumId: "alb-1",
    Album: "Album One",
    MediaSources: [{ Id: `src-${id}`, MediaStreams: [] }],
    ...overrides,
  };
}

function createFakeEngine() {
  const calls = {
    load: [] as AudioEngineLoadArgs[],
    play: 0,
    pause: 0,
    seek: [] as number[],
    setVolume: [] as number[],
    stop: 0,
  };
  let state: AudioEngineState = createDefaultAudioEngineState();
  let loadHandler:
    | ((args: AudioEngineLoadArgs) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string })
    | null = null;
  let pauseHandler: (() => Promise<boolean> | boolean) | null = null;
  let stopHandler: (() => Promise<boolean> | boolean) | null = null;

  const engine: AudioEngine = {
    async load(args) {
      calls.load.push(args);
      if (loadHandler) return loadHandler(args);
      state = {
        ...state,
        status: "playing",
        positionSeconds: args.startSeconds ?? 0,
        durationSeconds: 200,
        generationId: args.generationId,
        eofGenerationId: null,
        error: null,
      };
      return { ok: true };
    },
    async play() {
      calls.play += 1;
      state = { ...state, status: "playing" };
      return true;
    },
    async pause() {
      calls.pause += 1;
      if (pauseHandler) {
        const paused = await pauseHandler();
        if (paused) state = { ...state, status: "paused" };
        return paused;
      }
      state = { ...state, status: "paused" };
      return true;
    },
    async seek(seconds) {
      calls.seek.push(seconds);
      state = { ...state, positionSeconds: seconds };
      return true;
    },
    async setVolume(value) {
      calls.setVolume.push(value);
      state = { ...state, volume: value };
      return true;
    },
    async stop() {
      calls.stop += 1;
      if (stopHandler) {
        const stopped = await stopHandler();
        if (stopped) state = createDefaultAudioEngineState();
        return stopped;
      }
      state = createDefaultAudioEngineState();
      return true;
    },
    async getState() {
      return { ...state };
    },
  };

  return {
    engine,
    calls,
    setState(patch: Partial<AudioEngineState>) {
      state = { ...state, ...patch };
    },
    setLoadHandler(
      handler: (args: AudioEngineLoadArgs) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string },
    ) {
      loadHandler = handler;
    },
    setPauseHandler(handler: (() => Promise<boolean> | boolean) | null) {
      pauseHandler = handler;
    },
    setStopHandler(handler: (() => Promise<boolean> | boolean) | null) {
      stopHandler = handler;
    },
    getLoadGeneration(): number {
      return state.generationId;
    },
  };
}

function createPlaybackDeps(
  overrides: Partial<MusicStoreDeps> = {},
): Partial<MusicStoreDeps> {
  return {
    activeServerId: () => "srv-1",
    resolveSession: () => ({ session: SESSION }),
    fetchTrackLyrics: async () => ({ synced: false, lines: [], source: "none" }),
    reportMusicPlaybackStart: async () => {},
    reportMusicPlaybackProgress: async () => {},
    reportMusicPlaybackStopped: async () => {},
    pollIntervalMs: 60_000,
    ...overrides,
  };
}

function resetPlaybackTest() {
  resetMusicStoreForTest();
  setMusicStoreDepsForTest(createPlaybackDeps());
  const fake = createFakeEngine();
  setMusicStoreEngineForTest(fake.engine);
  return fake;
}

test("audio engine parsers tolerate malformed JSON and invalid fields", () => {
  expect(parseAudioEngineLoadReply("{bad")).toEqual({
    ok: false,
    error: "Invalid response from audio engine",
  });
  expect(parseAudioEngineLoadReply(JSON.stringify({ ok: true }))).toEqual({ ok: true });
  expect(parseAudioEngineLoadReply(JSON.stringify({ ok: false, error: "boom" }))).toEqual({
    ok: false,
    error: "boom",
  });
  expect(parseAudioEngineLoadReply("null")).toMatchObject({ ok: false });

  const malformed = parseAudioEngineState("{bad");
  expect(malformed).toEqual(createDefaultAudioEngineState());

  const partial = parseAudioEngineState(
    JSON.stringify({
      status: "playing",
      positionSeconds: 12.5,
      durationSeconds: 180,
      volume: 250,
      generationId: 7,
      eofGenerationId: 7,
      sampleRate: 44100,
      format: "flac",
    }),
  );
  expect(partial.status).toBe("playing");
  expect(partial.positionSeconds).toBe(12.5);
  expect(partial.durationSeconds).toBe(180);
  expect(partial.volume).toBe(100);
  expect(partial.generationId).toBe(7);
  expect(partial.eofGenerationId).toBe(7);
  expect(partial.sampleRate).toBe(44100);
  expect(partial.format).toBe("flac");
});

test("playAlbumAt starts the requested track with album context and supports navigation", async () => {
  const engine = resetPlaybackTest();
  try {
    const list = [makeTrack("t1"), makeTrack("t2"), makeTrack("t3")];

    await playAlbumAt(list, 1, "srv-1");

    expect(queueEntries().map((entry) => entry.itemId)).toEqual(["t1", "t2", "t3"]);
    expect(currentTrack()?.itemId).toBe("t2");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.load.length).toBe(1);
    expect(engine.calls.load[0]?.url).toContain("/Audio/t2/stream");
    expect(engine.calls.load[0]?.generationId).toBeGreaterThan(0);
    expect(engine.calls.play).toBe(1);

    await skipNext();
    expect(currentTrack()?.itemId).toBe("t3");
    expect(engine.calls.load.length).toBe(2);

    positionSeconds.set(10);
    await skipPrevious();
    expect(currentTrack()?.itemId).toBe("t3");
    expect(engine.calls.seek).toEqual([0]);
    expect(positionSeconds()).toBe(0);
  } finally {
    resetMusicStoreForTest();
  }
});

test("rapid skip discards the stale generation load response", async () => {
  const engine = resetPlaybackTest();
  try {

    let resolveFirstLoad: (value: { ok: boolean }) => void = () => {};
    const firstLoad = new Promise<{ ok: boolean }>((resolve) => {
      resolveFirstLoad = resolve;
    });
    let loadCount = 0;
    engine.setLoadHandler(() => {
      loadCount += 1;
      return loadCount === 1 ? firstLoad : { ok: true };
    });

    const firstPlay = playAlbumAt([makeTrack("a"), makeTrack("b")], 0, "srv-1");
    expect(engine.calls.load.length).toBe(1);

    await skipNext();
    expect(currentTrack()?.itemId).toBe("b");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.play).toBe(1);

    resolveFirstLoad({ ok: true });
    await firstPlay;

    expect(currentTrack()?.itemId).toBe("b");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.play).toBe(1);
    expect(engine.calls.load.length).toBe(2);
    expect(engine.calls.load[0]?.generationId).toBeLessThan(
      engine.calls.load[1]?.generationId ?? 0,
    );
  } finally {
    resetPlaybackTest();
  }
});

test("polling updates position/quality and EOF auto-advances the queue", async () => {
  const engine = resetPlaybackTest();
  try {
    const reports = { start: 0, stopped: 0 };
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        reportMusicPlaybackStart: async () => {
          reports.start += 1;
        },
        reportMusicPlaybackStopped: async () => {
          reports.stopped += 1;
        },
      }),
    );

    await playAlbumAt([makeTrack("e1"), makeTrack("e2")], 0, "srv-1");
    const firstGeneration = engine.calls.load[0]?.generationId ?? 0;

    engine.setState({
      status: "playing",
      positionSeconds: 42.5,
      durationSeconds: 200,
      generationId: firstGeneration,
      eofGenerationId: null,
      format: "flac",
      sampleRate: 96000,
      bitrate: 1411200,
    });
    await pollMusicEngineOnce();

    expect(positionSeconds()).toBe(42.5);
    expect(durationSeconds()).toBe(200);
    expect(audioQualityLabel()).toContain("FLAC");
    expect(audioQualityLabel()).toContain("96kHz");
    expect(audioQualityLabel()).toContain("1411k");

    engine.setState({ status: "idle", eofGenerationId: firstGeneration });
    await pollMusicEngineOnce();

    expect(currentTrack()?.itemId).toBe("e2");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.load.length).toBe(2);
    expect(engine.calls.load[1]?.url).toContain("/Audio/e2/stream");
    expect(engine.calls.load[1]?.generationId).toBeGreaterThan(firstGeneration);
    expect(positionSeconds()).toBe(0);
    expect(reports.start).toBe(2);
    expect(reports.stopped).toBeGreaterThanOrEqual(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("repeat-one replays the current track on EOF with a fresh load generation", async () => {
  const engine = resetPlaybackTest();
  try {

    await playAlbumAt([makeTrack("r1"), makeTrack("r2")], 0, "srv-1");
    expect(cycleRepeatMode()).toBe("all");
    expect(cycleRepeatMode()).toBe("one");
    expect(repeatMode()).toBe("one");

    const firstGeneration = engine.calls.load[0]?.generationId ?? 0;
    engine.setState({
      status: "idle",
      positionSeconds: 180,
      durationSeconds: 180,
      generationId: firstGeneration,
      eofGenerationId: firstGeneration,
    });
    await pollMusicEngineOnce();

    expect(currentTrack()?.itemId).toBe("r1");
    expect(engine.calls.load.length).toBe(2);
    expect(engine.calls.load[1]?.url).toContain("/Audio/r1/stream");
    expect(engine.calls.load[1]?.generationId).toBeGreaterThan(firstGeneration);
    expect(playbackStatus()).toBe("playing");
    expect(queueEntries().map((entry) => entry.itemId)).toEqual(["r1", "r2"]);
  } finally {
    resetMusicStoreForTest();
  }
});

test("playlist 403 marks the server read-only and short-circuits later mutations", async () => {
  resetPlaybackTest();
  try {
    let mutationCalls = 0;
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        addTracksToPlaylist: async () => {
          mutationCalls += 1;
          throw new PlaylistPermissionError("Forbidden", 403);
        },
        createMusicPlaylist: async () => {
          mutationCalls += 1;
          throw new PlaylistPermissionError("Forbidden", 403);
        },
      }),
    );
    selectedMusicServerId.set("srv-1");

    const first = await addTrackToPlaylistAction("pl-1", ["t-1"]);
    expect(first).toEqual({ ok: false, readOnly: true });
    expect(playlistReadOnlyByServer()["srv-1"]).toBe(true);
    expect(mutationCalls).toBe(1);

    const second = await addTrackToPlaylistAction("pl-1", ["t-2"]);
    expect(second).toEqual({ ok: false, readOnly: true });
    expect(mutationCalls).toBe(1);

    const createResult = await createPlaylistAction("Road Trip", []);
    expect(createResult).toEqual({ ok: false, readOnly: true });
    expect(mutationCalls).toBe(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("video focus pauses music and releasing video never auto-resumes", async () => {
  const engine = resetPlaybackTest();
  try {

    await playAlbumAt([makeTrack("f1")], 0, "srv-1");
    const generation = engine.calls.load[0]?.generationId ?? 0;
    engine.setState({
      status: "playing",
      positionSeconds: 30,
      durationSeconds: 180,
      generationId: generation,
    });
    positionSeconds.set(30);
    expect(engine.calls.pause).toBe(0);

    await notifyVideoPlaybackStarting();
    expect(playbackStatus()).toBe("paused");
    expect(engine.calls.pause).toBe(1);
    expect(currentTrack()?.itemId).toBe("f1");
    expect(queueEntries().length).toBe(1);
    expect(positionSeconds()).toBe(30);

    const playsBefore = engine.calls.play;
    notifyVideoPlaybackStopped();
    expect(playbackStatus()).toBe("paused");
    expect(engine.calls.play).toBe(playsBefore);
    expect(currentTrack()?.itemId).toBe("f1");
    expect(positionSeconds()).toBe(30);

    const resumed = await togglePlayPause();
    expect(resumed).toBe(true);
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.play).toBe(playsBefore + 1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("refreshMusicDiscovery discovers music servers and ignores non-music or offline servers", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { id: "srv-2", name: "Movies Only", url: "https://movies.example.com", userId: "u-2", username: "bob" },
      { id: "srv-3", name: "Offline", url: "https://offline.example.com", userId: "u-3", username: "carol" },
    ];
    const viewsByUserId: Record<string, MediaLibraryView[]> = {
      "u-1": [{ Id: "view-music", Name: "Music", CollectionType: "music" }],
      "u-2": [{ Id: "view-movies", Name: "Movies", CollectionType: "movies" }],
    };
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId }) => {
          if (sourceId === "srv-3") throw new Error("server offline");
          const server = servers.find((candidate) => candidate.id === sourceId);
          if (!server) return null;
          return {
            session: { ...SESSION, userId: server.userId, token: `token-${server.id}` },
          };
        },
        fetchMusicViews: async (session) => {
          if (session.userId === "u-3") throw new Error("offline");
          return viewsByUserId[session.userId] ?? [];
        },
        fetchMusicAlbums: async () => [],
      }),
    );

    const entries = await refreshMusicDiscovery();

    expect(entries.length).toBe(1);
    expect(entries[0]?.id).toBe("srv-1");
    expect(entries[0]?.name).toBe("Music Server");
    expect(entries[0]?.views.map((view) => view.Id)).toEqual(["view-music"]);
    expect(hasAnyMusicLibrary()).toBe(true);
    expect(selectedMusicServerId()).toBe("srv-1");
    expect(selectedMusicViewId()).toBe("view-music");
  } finally {
    resetMusicStoreForTest();
  }
});

test("buildMusicSystemMediaSnapshot maps music metadata, artwork, and capabilities", () => {
  const track: MusicQueueItem = {
    queueEntryId: "srv-1:tr-1:q1",
    sourceId: "srv-1",
    itemId: "tr-1",
    name: "Blue in Green",
    artists: ["Miles Davis", "Bill Evans"],
    albumId: "alb-1",
    albumName: "Kind of Blue",
    durationSeconds: 300,
    albumPrimaryImageTag: "art-tag",
  };

  const snap = buildMusicSystemMediaSnapshot({
    track,
    server: SERVER_A,
    status: "playing",
    durationSeconds: 300,
    positionSeconds: 42,
    volume: 80,
    muted: false,
    canGoNext: true,
    canGoPrevious: true,
  });
  expect(snap.status).toBe("playing");
  expect(snap.title).toBe("Blue in Green");
  expect(snap.artist).toBe("Miles Davis, Bill Evans");
  expect(snap.album).toBe("Kind of Blue");
  expect(snap.artUrl).toContain("/Items/alb-1/Images/Primary");
  expect(snap.artUrl).toContain("tag=art-tag");
  expect(snap.trackId).toBe("tr-1");
  expect(snap.durationSeconds).toBe(300);
  expect(snap.positionSeconds).toBe(42);
  expect(snap.canGoNext).toBe(true);
  expect(snap.canGoPrevious).toBe(true);
  expect(snap.canSeek).toBe(true);

  const empty = buildMusicSystemMediaSnapshot({
    track: null,
    server: SERVER_A,
    volume: 80,
    canGoNext: true,
    canGoPrevious: true,
  });
  expect(empty.status).toBe("stopped");
  expect(empty.title).toBe("");
  expect(empty.canGoNext).toBe(false);
  expect(empty.canGoPrevious).toBe(false);
  expect(empty.canSeek).toBe(false);

  const errored = buildMusicSystemMediaSnapshot({
    track,
    server: SERVER_A,
    status: "playing",
    error: "boom",
    volume: 50,
    canGoNext: true,
  });
  expect(errored.status).toBe("stopped");
  expect(errored.title).toBe("");

  const pausedFallback = buildMusicSystemMediaSnapshot({
    track,
    server: SERVER_A,
    paused: true,
    loading: true,
    volume: 50,
  });
  expect(pausedFallback.status).toBe("paused");
});

test("track loads stop polling until load resolves and still start playback from a paused engine", async () => {
  resetMusicStoreForTest();
  setMusicStoreDepsForTest(createPlaybackDeps());
  const engine = createFakeEngine();
  setMusicStoreEngineForTest(engine.engine);

  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeIntervals = new Set<unknown>();
  globalThis.setInterval = ((...args: unknown[]) => {
    const id = (originalSetInterval as unknown as (...rest: unknown[]) => unknown)(...args);
    activeIntervals.add(id);
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: unknown) => {
    activeIntervals.delete(id);
    (originalClearInterval as unknown as (value: unknown) => void)(id);
  }) as unknown as typeof clearInterval;

  try {
    let intervalsDuringLoad = -1;
    engine.setLoadHandler((args) => {
      intervalsDuringLoad = activeIntervals.size;
      engine.setState({
        status: "paused",
        generationId: args.generationId,
        durationSeconds: 200,
        positionSeconds: 0,
      });
      return { ok: true };
    });

    await playAlbumAt([makeTrack("p1"), makeTrack("p2")], 0, "srv-1");

    expect(intervalsDuringLoad).toBe(0);
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.play).toBe(1);
    expect(engine.calls.pause).toBe(0);
  } finally {
    resetMusicStoreForTest();
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  }
});

test("pausing while a track is loading keeps only that track paused", async () => {
  const engine = resetPlaybackTest();
  try {
    let resolveLoad: (value: { ok: boolean }) => void = () => undefined;
    engine.setLoadHandler(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const playing = playAlbumAt([makeTrack("l1")], 0, "srv-1");
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(playbackStatus()).toBe("loading");

    await togglePlayPause();
    expect(playbackStatus()).toBe("paused");

    resolveLoad({ ok: true });
    await playing;
    expect(playbackStatus()).toBe("paused");
    expect(engine.calls.play).toBe(0);
    expect(engine.calls.pause).toBeGreaterThanOrEqual(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("playlists load without a music library parentId and mutations use the target source", async () => {
  resetPlaybackTest();
  try {
    const playlistCalls: Array<{ sourceId: string; options: unknown }> = [];
    let addedSourceId = "";
    let addedPlaylistIds = "";
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Second Server", userId: "u-2" },
    ];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId }) => ({
          session: { ...SESSION, userId: `user-${sourceId}` },
        }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
        fetchMusicPlaylistsPage: async (session, options) => {
          playlistCalls.push({ sourceId: session.userId, options });
          return {
            items: [{ Id: "pl-1", Name: "Playlist", Type: "Playlist" }],
            rawCount: 1,
          };
        },
        fetchMusicPlaylists: async (session, options) => {
          playlistCalls.push({ sourceId: session.userId, options });
          return [{ Id: "pl-1", Name: "Playlist", Type: "Playlist" }];
        },
        addTracksToPlaylist: async (session, playlistId, itemIds) => {
          addedSourceId = session.userId;
          addedPlaylistIds = `${playlistId}:${itemIds.join(",")}`;
        },
      }),
    );

    await refreshMusicDiscovery();
    expect(selectedMusicServerId()).toBe("srv-1");

    await setMusicSubTab("playlists");
    expect(playlistCalls).toHaveLength(1);
    expect(playlistCalls[0]?.options).toMatchObject({
      parentId: "view-music",
      startIndex: 0,
      limit: 60,
    });
    expect(playlists().map((playlist) => playlist.Id)).toEqual(["pl-1"]);

    playlistCalls.length = 0;
    await ensurePlaylistsLoaded("srv-2");
    expect(playlistCalls).toHaveLength(1);
    expect(playlistCalls[0]?.sourceId).toBe("user-srv-2");
    expect(playlistCalls[0]?.options).toBeUndefined();
    await ensurePlaylistsLoaded("srv-2");
    expect(playlistCalls).toHaveLength(1);

    const result = await addTrackToPlaylistAction("pl-1", ["tr-1"], "srv-2");
    expect(result).toEqual({ ok: true, readOnly: false });
    expect(addedSourceId).toBe("user-srv-2");
    expect(addedPlaylistIds).toBe("pl-1:tr-1");
  } finally {
    resetMusicStoreForTest();
  }
});

test("syncMusicToActiveServer follows the active server with music and closes detail", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Second Server", userId: "u-2" },
    ];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-2",
        resolveSession: ({ sourceId }) => ({
          session: { ...SESSION, userId: `user-${sourceId}` },
        }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
      }),
    );

    await refreshMusicDiscovery();
    expect(selectedMusicServerId()).toBe("srv-2");

    selectedMusicServerId.set("srv-1");
    activeMusicDetail.set({
      kind: "album",
      album: { Id: "alb-1", Name: "Album", Type: "MusicAlbum" },
      tracks: [],
      sourceId: "srv-1",
    });

    syncMusicToActiveServer("srv-2");

    expect(selectedMusicServerId()).toBe("srv-2");
    expect(selectedMusicViewId()).toBe("view-music");
    expect(activeMusicDetail()).toBeNull();
  } finally {
    resetMusicStoreForTest();
  }
});

test("switching source clears stale browse lists immediately and keeps row identity", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Second Server", userId: "u-2" },
    ];
    let resolveBAlbums: (albums: MusicAlbum[]) => void = () => {};
    const bAlbums = new Promise<MusicAlbum[]>((resolve) => {
      resolveBAlbums = resolve;
    });
    const detailUsers: string[] = [];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId, userId }) => ({
          session: {
            ...SESSION,
            userId: userId ?? (sourceId === "srv-2" ? "u-2" : "u-1"),
          },
          accountGeneration: 0,
        }),
        fetchMusicViews: async (session) => [
          { Id: `view-${session.userId}`, Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async (session) => {
          if (session.userId === "u-2") return bAlbums;
          return [{ Id: "alb-a", Name: "Album A", Type: "MusicAlbum" }];
        },
        fetchAlbumTracks: async (session) => {
          detailUsers.push(session.userId);
          return [];
        },
      }),
    );

    await refreshMusicDiscovery();
    expect(albums().map((album) => album.Id)).toEqual(["alb-a"]);
    expect(musicBrowseSnapshot()).toMatchObject({
      sourceId: "srv-1",
      userId: "u-1",
      viewId: "view-u-1",
    });

    const switching = selectMusicServer("srv-2");
    expect(albums()).toEqual([]);
    expect(musicBrowseSnapshot()).toBeNull();

    await openAlbumDetail(
      { Id: "alb-a", Name: "Album A", Type: "MusicAlbum" },
      "srv-1",
      "u-1",
    );
    expect(detailUsers).toEqual(["u-1"]);
    expect(activeMusicDetail()).toMatchObject({ sourceId: "srv-1", userId: "u-1" });

    resolveBAlbums([{ Id: "alb-b", Name: "Album B", Type: "MusicAlbum" }]);
    await switching;
    expect(selectedMusicServerId()).toBe("srv-2");
    expect(albums().map((album) => album.Id)).toEqual(["alb-b"]);
    expect(musicBrowseSnapshot()).toMatchObject({
      sourceId: "srv-2",
      userId: "u-2",
      viewId: "view-u-2",
    });
  } finally {
    resetMusicStoreForTest();
  }
});

test("refreshMusicDiscoveryAndSync selects target before loading browse once", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Second Server", userId: "u-2" },
    ];
    const albumUsers: string[] = [];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId, userId }) => ({
          session: {
            ...SESSION,
            userId: userId ?? (sourceId === "srv-2" ? "u-2" : "u-1"),
          },
        }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async (session) => {
          albumUsers.push(session.userId);
          return [{ Id: `alb-${session.userId}`, Name: "Album", Type: "MusicAlbum" }];
        },
      }),
    );

    await refreshMusicDiscoveryAndSync("srv-2");
    expect(albumUsers).toEqual(["u-2"]);
    expect(selectedMusicServerId()).toBe("srv-2");
    expect(albums().map((album) => album.Id)).toEqual(["alb-u-2"]);
    expect(musicBrowseSnapshot()?.sourceId).toBe("srv-2");
  } finally {
    resetMusicStoreForTest();
  }
});

test("skip to unavailable session keeps old playback, queue cursor, polling, and reports", async () => {
  const engine = resetPlaybackTest();
  try {
    const reports = { stopped: 0 };
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        resolveSession: ({ sourceId }) =>
          sourceId === "bad" ? null : { session: SESSION },
        reportMusicPlaybackStopped: async () => {
          reports.stopped += 1;
        },
      }),
    );

    const entries: MusicQueueItem[] = [
      {
        queueEntryId: "srv-1:a:q1",
        sourceId: "srv-1",
        itemId: "a",
        name: "A",
        artists: [],
        durationSeconds: 180,
      },
      {
        queueEntryId: "bad:b:q2",
        sourceId: "bad",
        itemId: "b",
        name: "B",
        artists: [],
        durationSeconds: 180,
      },
    ];
    await playAlbumAt(entries, 0, "srv-1");
    const generation = engine.calls.load[0]?.generationId ?? 0;
    engine.setState({
      status: "playing",
      positionSeconds: 20,
      durationSeconds: 180,
      generationId: generation,
      eofGenerationId: null,
    });
    expect(currentTrack()?.itemId).toBe("a");
    expect(playbackStatus()).toBe("playing");

    await skipNext();

    expect(currentTrack()?.itemId).toBe("a");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.load.length).toBe(1);
    expect(engine.calls.stop).toBe(0);
    expect(reports.stopped).toBe(0);
    expect(playbackErrorInfo()?.key).toBe("music.errorSessionUnavailable");
    expect(playbackError()).toBe(localizeMusicError(playbackErrorInfo()));
    engine.setState({ status: "playing", positionSeconds: 33, generationId: generation });
    await pollMusicEngineOnce();
    expect(positionSeconds()).toBe(33);

    // The queue cursor was restored; a second skip retries B instead of advancing past it.
    await skipNext();
    expect(currentTrack()?.itemId).toBe("a");
    expect(playbackStatus()).toBe("playing");
    expect(engine.calls.load.length).toBe(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("video focus pause failure leaves playback, polling, reporting, and suspension untouched", async () => {
  for (const mode of ["false", "throw"] as const) {
    const engine = resetPlaybackTest();
    try {
      let pauseReports = 0;
      setMusicStoreDepsForTest(
        createPlaybackDeps({
          reportMusicPlaybackProgress: async (_session, payload) => {
            if (payload.IsPaused) pauseReports += 1;
          },
        }),
      );
      await playAlbumAt([makeTrack("f1")], 0, "srv-1");
      const generation = engine.calls.load[0]?.generationId ?? 0;
      engine.setState({
        status: "playing",
        positionSeconds: 10,
        durationSeconds: 180,
        generationId: generation,
      });
      engine.setPauseHandler(
        mode === "false"
          ? () => false
          : () => {
              throw new Error("pause failed");
            },
      );

      const focus = await notifyVideoPlaybackStarting();

      expect(focus.pauseFailed).toBe(true);
      expect(playbackStatus()).toBe("playing");
      expect(pauseReports).toBe(0);
      engine.setState({ status: "playing", positionSeconds: 12, generationId: generation });
      await pollMusicEngineOnce();
      expect(positionSeconds()).toBe(12);
      expect(engine.calls.pause).toBe(1);
    } finally {
      resetMusicStoreForTest();
    }
  }
});

test("video focus pause success and readback confirmation commit paused state", async () => {
  const engine = resetPlaybackTest();
  try {
    let pauseReports = 0;
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        reportMusicPlaybackProgress: async (_session, payload) => {
          if (payload.IsPaused) pauseReports += 1;
        },
      }),
    );
    await playAlbumAt([makeTrack("f1")], 0, "srv-1");
    const generation = engine.calls.load[0]?.generationId ?? 0;
    engine.setState({
      status: "playing",
      positionSeconds: 10,
      durationSeconds: 180,
      generationId: generation,
    });
    // pause() reports false but native readback confirms the engine is paused.
    engine.setPauseHandler(() => {
      engine.setState({ status: "paused" });
      return false;
    });
    const focus = await notifyVideoPlaybackStarting();
    expect(focus.pauseFailed).toBe(false);
    expect(playbackStatus()).toBe("paused");
    expect(pauseReports).toBe(1);
    notifyVideoPlaybackStopped();

    let releasePause: (paused: boolean) => void = () => {};
    engine.setPauseHandler(
      () =>
        new Promise<boolean>((resolve) => {
          releasePause = resolve;
        }),
    );
    engine.setState({ status: "playing", generationId: generation });
    playbackStatus.set("playing");
    const starting = notifyVideoPlaybackStarting();
    await Promise.resolve();
    expect(playbackStatus()).toBe("playing");
    releasePause(true);
    await starting;
    expect(playbackStatus()).toBe("paused");
    expect(pauseReports).toBe(2);
    notifyVideoPlaybackStopped();
    expect(playbackStatus()).toBe("paused");
  } finally {
    resetMusicStoreForTest();
  }
});

test("load completion preempt pause failure reads back state without committing paused or Pause report", async () => {
  const engine = resetPlaybackTest();
  try {
    let pauseReports = 0;
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        reportMusicPlaybackProgress: async (_session, payload) => {
          if (payload.IsPaused) pauseReports += 1;
        },
      }),
    );
    let resolveLoad: (value: { ok: boolean }) => void = () => {};
    engine.setLoadHandler(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const playing = playAlbumAt([makeTrack("l1")], 0, "srv-1");
    await Promise.resolve();
    await Promise.resolve();
    expect(playbackStatus()).toBe("loading");
    const generation = engine.calls.load[0]?.generationId ?? 0;
    engine.setState({ status: "loading", generationId: generation });
    await notifyVideoPlaybackStarting();
    expect(playbackStatus()).toBe("loading");
    expect(pauseReports).toBe(0);

    engine.setPauseHandler(() => false);
    engine.setState({ status: "playing", generationId: generation, positionSeconds: 5 });
    resolveLoad({ ok: true });
    await playing;

    expect(playbackStatus()).toBe("playing");
    expect(pauseReports).toBe(0);
    engine.setState({ status: "playing", positionSeconds: 9, generationId: generation });
    await pollMusicEngineOnce();
    expect(positionSeconds()).toBe(9);
  } finally {
    resetMusicStoreForTest();
  }
});

test("favorite completion does not insert old-source track into another source favorites", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Second Server", userId: "u-2" },
    ];
    let resolveFavorite: () => void = () => {};
    const favoriteGate = new Promise<void>((resolve) => {
      resolveFavorite = resolve;
    });
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId, userId }) => ({
          session: {
            ...SESSION,
            userId: userId ?? (sourceId === "srv-2" ? "u-2" : "u-1"),
          },
          accountGeneration: 0,
        }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
        fetchMusicTracks: async () => [],
        setItemFavorite: async () => {
          await favoriteGate;
        },
      }),
    );

    await refreshMusicDiscovery();
    await selectMusicServer("srv-2");
    await setMusicSubTab("favorites");
    expect(favoriteTracks()).toEqual([]);
    expect(musicBrowseSnapshot()).toMatchObject({ sourceId: "srv-2", userId: "u-2" });

    const pending = toggleTrackFavorite(makeTrack("old"), "srv-1", "u-1");
    resolveFavorite();
    await pending;

    expect(favoriteTracks()).toEqual([]);
    expect(musicBrowseStale()).toBe(true);
  } finally {
    resetMusicStoreForTest();
  }
});

test("favorite completion skips stale account generation and marks the query stale", async () => {
  resetPlaybackTest();
  try {
    let generation = 1;
    let resolveFavorite: () => void = () => {};
    const favoriteGate = new Promise<void>((resolve) => {
      resolveFavorite = resolve;
    });
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        resolveSession: () => ({ session: SESSION, accountGeneration: generation }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
        fetchMusicTracks: async () => [],
        setItemFavorite: async () => {
          await favoriteGate;
        },
      }),
    );
    const servers: EmbyServerConfig[] = [SERVER_A];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: () => ({ session: SESSION, accountGeneration: generation }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
        fetchMusicTracks: async () => [],
        setItemFavorite: async () => {
          await favoriteGate;
        },
      }),
    );
    await refreshMusicDiscovery();
    await setMusicSubTab("favorites");
    const pending = toggleTrackFavorite(makeTrack("old"), "srv-1", "u-1");
    generation = 2;
    resolveFavorite();
    await pending;
    expect(favoriteTracks()).toEqual([]);
    expect(musicBrowseStale()).toBe(true);
  } finally {
    resetMusicStoreForTest();
  }
});

test("playlist picker fixes source/target, blocks submit while loading, and retries isolated errors", async () => {
  resetPlaybackTest();
  try {
    let gate: Promise<void> | null = null;
    let failLoad = false;
    const playlistUsers: string[] = [];
    const added: Array<{ userId: string; playlistId: string; ids: string[] }> = [];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        resolveSession: ({ sourceId, userId }) => ({
          session: {
            ...SESSION,
            userId: userId ?? (sourceId === "srv-2" ? "u-2" : "u-1"),
          },
          accountGeneration: 0,
        }),
        fetchMusicPlaylists: async (session) => {
          playlistUsers.push(session.userId);
          if (gate) await gate;
          if (failLoad) throw new Error("picker offline");
          return [{ Id: `pl-${session.userId}`, Name: "Playlist", Type: "Playlist" }];
        },
        addTracksToPlaylist: async (session, playlistId, itemIds) => {
          added.push({ userId: session.userId, playlistId, ids: itemIds });
        },
      }),
    );

    let releaseGate: () => void = () => {};
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const trackA = makeTrack("t-a");
    const opening = openMusicPlaylistPicker(
      { sourceId: "srv-1", userId: "u-1" },
      trackA,
    );
    expect(musicPlaylistPicker()).toMatchObject({
      open: true,
      sourceId: "srv-1",
      userId: "u-1",
      itemIds: ["t-a"],
      loading: true,
    });
    const blocked = await submitAddToMusicPlaylist("pl-u-1");
    expect(blocked.ok).toBe(false);
    expect(added).toEqual([]);

    gate = null;
    releaseGate();
    await opening;
    expect(musicPlaylistPicker().loading).toBe(false);
    expect(musicPlaylistPicker().playlists.map((playlist) => playlist.Id)).toEqual([
      "pl-u-1",
    ]);

    // Auto-advancing playback must not change the picker's fixed target.
    currentTrack.set({
      queueEntryId: "srv-2:other:q9",
      sourceId: "srv-2",
      itemId: "other",
      name: "Other",
      artists: [],
      durationSeconds: 120,
    });
    const result = await submitAddToMusicPlaylist("pl-u-1");
    expect(result).toEqual({ ok: true, readOnly: false });
    expect(added).toEqual([
      { userId: "u-1", playlistId: "pl-u-1", ids: ["t-a"] },
    ]);
    expect(musicPlaylistPicker().open).toBe(false);

    failLoad = true;
    await openMusicPlaylistPicker({ sourceId: "srv-1", userId: "u-1" }, makeTrack("t-b"));
    expect(musicPlaylistPicker().error?.key).toBe("music.playlistLoadFailed");
    expect(musicBrowseError()).toBeNull();
    expect(musicDetailError()).toBeNull();

    failLoad = false;
    await retryMusicPlaylistPicker();
    expect(musicPlaylistPicker().error).toBeNull();
    expect(musicPlaylistPicker().playlists.length).toBe(1);
    expect(playlistUsers.length).toBeGreaterThanOrEqual(3);
    closeMusicPlaylistPicker();
    expect(musicPlaylistPicker().open).toBe(false);
  } finally {
    resetMusicStoreForTest();
  }
});

test("music browse paginates by raw counts, isolates queries, filters playlists, and shuffles full set", async () => {
  resetPlaybackTest();
  try {
    let albumTotal = 61;
    const albumStarts: number[] = [];
    const playlistStarts: number[] = [];
    const trackStarts: number[] = [];
    const makeAlbums = (count: number): MusicAlbum[] =>
      Array.from({ length: count }, (_, index) => ({
        Id: `alb-${index + 1}`,
        Name: `Album ${index + 1}`,
        Type: "MusicAlbum",
      }));
    const trackList: MusicTrack[] = [
      ...Array.from({ length: 60 }, (_, index) => makeTrack(`tr-${index + 1}`)),
      makeTrack("tr-60"),
      makeTrack("tr-61"),
    ];
    const playlistPages: MusicPlaylist[][] = [
      [{ Id: "pl-audio-1", Name: "Audio 1", Type: "Playlist" }],
      [{ Id: "pl-audio-2", Name: "Audio 2", Type: "Playlist" }],
    ];
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => [SERVER_A],
        activeServerId: () => "srv-1",
        resolveSession: () => ({ session: SESSION, accountGeneration: 0 }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async (_session, options) => {
          const start = options?.startIndex ?? 0;
          albumStarts.push(start);
          return makeAlbums(albumTotal).slice(start, start + 60);
        },
        fetchMusicArtists: async () => [],
        fetchMusicTracks: async (_session, options) => {
          const start = options?.startIndex ?? 0;
          trackStarts.push(start);
          if (options?.favoritesOnly) return [];
          return trackList.slice(start, start + 60);
        },
        fetchMusicPlaylistsPage: async (_session, options) => {
          const start = options?.startIndex ?? 0;
          playlistStarts.push(start);
          if (start === 0) return { items: playlistPages[0], rawCount: 60 };
          return { items: playlistPages[1], rawCount: 1 };
        },
      }),
    );

    await refreshMusicDiscovery();
    expect(albums().length).toBe(60);
    expect(musicBrowseHasMore()).toBe(true);
    expect(musicBrowseSnapshot()).toMatchObject({
      sourceId: "srv-1",
      userId: "u-1",
      tab: "albums",
      nextStartIndex: 60,
    });
    await loadMoreMusicBrowse();
    expect(albums().length).toBe(61);
    expect(albums()[60]?.Id).toBe("alb-61");
    expect(musicBrowseHasMore()).toBe(false);
    expect(albumStarts).toEqual([0, 60]);

    await setMusicFilterQuery("search");
    expect(musicBrowseSnapshot()).toMatchObject({
      searchTerm: "search",
      nextStartIndex: 60,
    });
    expect(albumStarts[albumStarts.length - 1]).toBe(0);

    albumTotal = 0;
    await refreshMusicBrowse();
    expect(albums()).toEqual([]);
    expect(musicBrowseHasMore()).toBe(false);
    expect(musicBrowseSnapshot()?.nextStartIndex).toBe(0);

    albumTotal = 60;
    await refreshMusicBrowse();
    expect(albums().length).toBe(60);
    expect(musicBrowseHasMore()).toBe(true);
    await loadMoreMusicBrowse();
    expect(albums().length).toBe(60);
    expect(musicBrowseHasMore()).toBe(false);

    await setMusicFilterQuery("");
    await setMusicSubTab("playlists");
    expect(playlists().map((playlist) => playlist.Id)).toEqual(["pl-audio-1"]);
    expect(musicBrowseHasMore()).toBe(true);
    expect(musicBrowseSnapshot()?.nextStartIndex).toBe(60);
    await setMusicFilterQuery("2");
    expect(playlists().map((playlist) => playlist.Id)).toEqual(["pl-audio-1"]);
    expect(musicFilteredPlaylists().map((playlist) => playlist.Id)).toEqual([]);
    await loadMoreMusicBrowse();
    expect(playlists().map((playlist) => playlist.Id)).toEqual([
      "pl-audio-1",
      "pl-audio-2",
    ]);
    expect(musicFilteredPlaylists().map((playlist) => playlist.Id)).toEqual(["pl-audio-2"]);
    expect(playlistStarts).toEqual([0, 0, 60]);

    await setMusicFilterQuery("");
    await setMusicSubTab("tracks");
    expect(tracks().length).toBe(60);
    expect(musicBrowseHasMore()).toBe(true);
    const full = await loadAllMusicBrowseTracks();
    expect(full.length).toBe(61);
    expect(new Set(full.map((track) => track.Id)).size).toBe(61);
    expect(full.some((track) => track.Id === "tr-61")).toBe(true);
    expect(trackStarts.slice(-2)).toEqual([0, 60]);
  } finally {
    resetMusicStoreForTest();
  }
});

test("music discovery distinguishes success, empty, and failed sources and retries failures", async () => {
  resetPlaybackTest();
  try {
    const servers: EmbyServerConfig[] = [
      SERVER_A,
      { ...SERVER_A, id: "srv-2", name: "Movies", userId: "u-2" },
      { ...SERVER_A, id: "srv-3", name: "Offline", userId: "u-3" },
    ];
    let offline = true;
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => servers,
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId, userId }) => {
          if (sourceId === "srv-3" && offline) throw new Error("server offline");
          return {
            session: {
              ...SESSION,
              userId: userId ?? (sourceId === "srv-2" ? "u-2" : sourceId === "srv-3" ? "u-3" : "u-1"),
            },
          };
        },
        fetchMusicViews: async (session) => {
          if (session.userId === "u-2") {
            return [{ Id: "view-movies", Name: "Movies", CollectionType: "movies" }];
          }
          return [{ Id: "view-music", Name: "Music", CollectionType: "music" }];
        },
        fetchMusicAlbums: async () => [],
      }),
    );

    await refreshMusicDiscovery();
    expect(musicServers().map((entry) => entry.id)).toEqual(["srv-1"]);
    expect(musicDiscoveryStates()["srv-1"]?.status).toBe("success");
    expect(musicDiscoveryStates()["srv-2"]?.status).toBe("empty");
    expect(musicDiscoveryStates()["srv-3"]?.status).toBe("failed");
    expect(failedMusicDiscoverySources().map((source) => source.sourceId)).toEqual([
      "srv-3",
    ]);

    offline = false;
    await retryMusicDiscoveryForSource("srv-3");
    expect(musicDiscoveryStates()["srv-3"]?.status).toBe("success");
    expect(failedMusicDiscoverySources()).toEqual([]);
    expect(musicServers().map((entry) => entry.id)).toEqual(["srv-1", "srv-3"]);
  } finally {
    resetMusicStoreForTest();
  }
});

test("all failed music discovery keeps failure states instead of reporting an empty library", async () => {
  resetPlaybackTest();
  try {
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => [SERVER_A],
        activeServerId: () => "srv-1",
        resolveSession: () => {
          throw new Error("offline");
        },
        fetchMusicAlbums: async () => [],
      }),
    );
    await refreshMusicDiscovery();
    expect(musicServers()).toEqual([]);
    expect(musicDiscoveryStates()["srv-1"]?.status).toBe("failed");
    expect(failedMusicDiscoverySources().length).toBe(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("browse, detail, and picker errors stay isolated", async () => {
  resetMusicStoreForTest();
  setMusicStoreDepsForTest(
    createPlaybackDeps({
      listServers: () => [SERVER_A],
      activeServerId: () => "srv-1",
      resolveSession: () => ({ session: SESSION }),
      fetchMusicViews: async () => [
        { Id: "view-music", Name: "Music", CollectionType: "music" },
      ],
      fetchMusicAlbums: async () => {
        throw new Error("browse boom");
      },
      fetchAlbumTracks: async () => {
        throw new Error("detail boom");
      },
      fetchMusicPlaylists: async () => {
        throw new Error("picker boom");
      },
    }),
  );
  try {
    await refreshMusicDiscovery();
    expect(musicBrowseError()?.key).toBe("music.errorRequestFailed");
    expect(musicBrowseError()?.raw).toContain("browse boom");
    expect(musicDetailError()).toBeNull();

    await openAlbumDetail(
      { Id: "alb-1", Name: "Album", Type: "MusicAlbum" },
      "srv-1",
      "u-1",
    );
    expect(musicDetailError()?.key).toBe("music.errorRequestFailed");
    expect(musicDetailError()?.raw).toContain("detail boom");
    expect(musicBrowseError()?.key).toBe("music.errorRequestFailed");

    await openMusicPlaylistPicker({ sourceId: "srv-1", userId: "u-1" }, makeTrack("t-1"));
    expect(musicPlaylistPicker().error?.key).toBe("music.playlistLoadFailed");
    expect(musicPlaylistPicker().error?.raw).toContain("picker boom");
    expect(musicBrowseError()?.key).toBe("music.errorRequestFailed");
    expect(musicDetailError()?.key).toBe("music.errorRequestFailed");
  } finally {
    resetMusicStoreForTest();
  }
});

test("music track cache is account-scoped, bounded, evictable, and pruned on queue clear", async () => {
  const engine = resetPlaybackTest();
  try {
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => [SERVER_A],
        activeServerId: () => "srv-1",
        resolveSession: ({ userId }) => ({
          session: { ...SESSION, userId: userId ?? "u-1" },
          accountGeneration: 0,
        }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
        fetchMusicTracks: async () =>
          Array.from({ length: 1600 }, (_, index) => makeTrack(`bulk-${index}`)),
      }),
    );

    await playAlbumAt([makeTrack("t1")], 0, "srv-1", "u-1");
    expect(queueEntries()[0]?.userId).toBe("u-1");
    expect(getCachedMusicTrackForTest("srv-1", "t1", "u-1")?.Id).toBe("t1");
    expect(getCachedMusicTrackForTest("srv-1", "t1", "u-2")).toBeUndefined();
    evictMusicSourceCache("srv-1", "u-1");
    expect(getCachedMusicTrackForTest("srv-1", "t1", "u-1")).toBeUndefined();

    await refreshMusicDiscovery();
    await setMusicSubTab("tracks");
    expect(musicTrackCacheSizeForTest()).toBeLessThanOrEqual(1500);
    expect(musicTrackCacheSizeForTest()).toBeGreaterThan(0);
    const cachedBeforeStop = musicTrackCacheSizeForTest();
    expect(cachedBeforeStop).toBe(1500);
    // New account under the same source cannot read the previous account's metadata.
    expect(getCachedMusicTrackForTest("srv-1", "bulk-1599", "u-2")).toBeUndefined();
    expect(getCachedMusicTrackForTest("srv-1", "bulk-1599", "u-1")?.Id).toBe("bulk-1599");

    await stopMusicSession();
    expect(musicTrackCacheSizeForTest()).toBe(0);
    expect(engine.calls.stop).toBeGreaterThanOrEqual(1);
  } finally {
    resetMusicStoreForTest();
  }
});

test("music discovery evicts cache for a replaced account", async () => {
  resetPlaybackTest();
  try {
    let userId = "u-1";
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => [{ ...SERVER_A, userId }],
        activeServerId: () => "srv-1",
        resolveSession: () => ({ session: { ...SESSION, userId }, accountGeneration: 0 }),
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => [],
      }),
    );
    await refreshMusicDiscovery();
    await playAlbumAt([makeTrack("t1")], 0, "srv-1", "u-1");
    expect(getCachedMusicTrackForTest("srv-1", "t1", "u-1")).toBeDefined();

    userId = "u-2";
    await refreshMusicDiscovery();
    expect(getCachedMusicTrackForTest("srv-1", "t1", "u-1")).toBeUndefined();
  } finally {
    resetMusicStoreForTest();
  }
});

test("stale stop completion does not clear a newly started session", async () => {
  const engine = resetPlaybackTest();
  try {
    await playAlbumAt([makeTrack("a")], 0, "srv-1");
    let resolveStop: (stopped: boolean) => void = () => {};
    engine.setStopHandler(
      () =>
        new Promise<boolean>((resolve) => {
          resolveStop = resolve;
        }),
    );
    const stopping = stopMusicSession();
    await playAlbumAt([makeTrack("b")], 0, "srv-1");
    expect(currentTrack()?.itemId).toBe("b");
    expect(playbackStatus()).toBe("playing");

    resolveStop(false);
    await stopping;

    expect(currentTrack()?.itemId).toBe("b");
    expect(playbackStatus()).toBe("playing");
    expect(queueEntries().map((entry) => entry.itemId)).toEqual(["b"]);
  } finally {
    resetMusicStoreForTest();
  }
});

test("music errors expose i18n keys while keeping raw exceptions in diagnostics", async () => {
  resetPlaybackTest();
  try {
    setMusicStoreDepsForTest(
      createPlaybackDeps({
        listServers: () => [SERVER_A],
        activeServerId: () => "srv-1",
        resolveSession: ({ sourceId }) =>
          sourceId === "missing" ? null : { session: SESSION, accountGeneration: 0 },
        fetchMusicViews: async () => [
          { Id: "view-music", Name: "Music", CollectionType: "music" },
        ],
        fetchMusicAlbums: async () => {
          throw new Error("raw browse failure");
        },
      }),
    );

    await refreshMusicDiscovery();
    expect(musicBrowseError()?.key).toBe("music.errorRequestFailed");
    expect(musicBrowseError()?.raw).toContain("raw browse failure");
    expect(localizeMusicError(musicBrowseError())).toBe(t("music.errorRequestFailed"));

    await playAlbumAt([makeTrack("bad-track")], 0, "missing");
    expect(playbackErrorInfo()?.key).toBe("music.errorSessionUnavailable");
    expect(playbackError()).toBe(t("music.errorSessionUnavailable"));

    await openAlbumDetail(
      { Id: "alb-1", Name: "Album", Type: "MusicAlbum" },
      "missing",
    );
    expect(musicDetailError()?.key).toBe("music.errorSessionUnavailable");
  } finally {
    resetMusicStoreForTest();
  }
});
