import { expect, test } from "nsh/test";
import {
  PlaylistPermissionError,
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
  audioQualityLabel,
  createPlaylistAction,
  currentTrack,
  cycleRepeatMode,
  durationSeconds,
  ensurePlaylistsLoaded,
  hasAnyMusicLibrary,
  notifyVideoPlaybackStarting,
  notifyVideoPlaybackStopped,
  playbackStatus,
  playlistReadOnlyByServer,
  playlists,
  playAlbumAt,
  pollMusicEngineOnce,
  positionSeconds,
  queueEntries,
  refreshMusicDiscovery,
  repeatMode,
  resetMusicStoreForTest,
  selectedMusicServerId,
  selectedMusicViewId,
  setMusicStoreDepsForTest,
  setMusicStoreEngineForTest,
  setMusicSubTab,
  skipNext,
  skipPrevious,
  syncMusicToActiveServer,
  togglePlayPause,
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
    expect(playlistCalls[0]?.options).toBeUndefined();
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
    });

    syncMusicToActiveServer("srv-2");

    expect(selectedMusicServerId()).toBe("srv-2");
    expect(selectedMusicViewId()).toBe("view-music");
    expect(activeMusicDetail()).toBeNull();
  } finally {
    resetMusicStoreForTest();
  }
});
