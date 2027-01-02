import { expect, test } from "nsh/test";
import {
  buildSystemMediaSnapshot,
  createSystemMediaController,
  dispatchSystemMediaCommand,
  parseSystemMediaCommand,
  sharedSystemMedia,
  type SystemMediaBackend,
  type SystemMediaHandlers,
} from "./systemMedia";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { EmbyServerConfig } from "../../lib/emby/types";
import {
  resetRouteRuntimeState,
  setActiveRouteForServer,
} from "../../lib/mediabrowser/routes";

const SERVER: EmbyServerConfig = {
  id: "srv-1",
  name: "Home",
  url: "https://media.example.com",
  username: "alice",
  userId: "u-1",
};

test("buildSystemMediaSnapshot formats episode and movie metadata accurately", () => {
  const episode: EmbyMediaItem = {
    Id: "ep-5",
    Name: "The Journey",
    Type: "Episode",
    SeriesId: "ser-1",
    SeriesName: "Frieren",
    ParentIndexNumber: 1,
    IndexNumber: 5,
  };
  const snap = buildSystemMediaSnapshot({
    item: episode,
    server: SERVER,
    paused: false,
    loading: false,
    error: null,
    durationSeconds: 1440,
    positionSeconds: 120,
    rate: 1.25,
    volume: 80,
    muted: false,
    canGoNext: true,
  });
  expect(snap.status).toBe("playing");
  expect(snap.title).toBe("S01E05 · The Journey");
  expect(snap.artist).toBe("Frieren");
  expect(snap.album).toBe("Season 1");
  expect(snap.artUrl).toContain("/Items/ser-1/Images/Primary");
  expect(snap.canGoNext).toBe(true);
  expect(snap.canSeek).toBe(true);

  const movie: EmbyMediaItem = {
    Id: "mov-1",
    Name: "Dune",
    Type: "Movie",
    ProductionYear: 2021,
    ImageTags: { Primary: "mov-tag" },
  };
  const movieSnap = buildSystemMediaSnapshot({
    item: movie,
    server: SERVER,
    paused: true,
    loading: false,
    error: null,
    durationSeconds: 9300,
    positionSeconds: 300,
    rate: 1.0,
    volume: 70,
    muted: true,
    canGoNext: false,
  });
  expect(movieSnap.status).toBe("paused");
  expect(movieSnap.title).toBe("Dune");
  expect(movieSnap.artist).toBe("2021");
  expect(movieSnap.volume).toBe(0);
  expect(movieSnap.artUrl).toContain("/Items/mov-1/Images/Primary");
});

test("buildSystemMediaSnapshot resolves artwork URL from active route instead of raw server.url", () => {
  resetRouteRuntimeState();
  const multiRouteServer: EmbyServerConfig = {
    ...SERVER,
    id: "srv-multi",
    url: "https://remote.example.com",
    routes: [
      { id: "remote", name: "Remote", url: "https://remote.example.com" },
      { id: "lan", name: "LAN", url: "http://192.168.1.50:8096", isLocal: true },
    ],
  };
  setActiveRouteForServer("srv-multi", "lan");

  const snap = buildSystemMediaSnapshot({
    item: {
      Id: "mov-9",
      Name: "Arrival",
      Type: "Movie",
      ImageTags: { Primary: "tag-9" },
    },
    server: multiRouteServer,
    paused: false,
    loading: false,
    error: null,
    durationSeconds: 6960,
    positionSeconds: 45,
    rate: 1,
    volume: 100,
    muted: false,
    canGoNext: false,
  });

  expect(snap.artUrl.startsWith("http://192.168.1.50:8096/")).toBe(true);
  expect(snap.artUrl).toContain("/Items/mov-9/Images/Primary");
  resetRouteRuntimeState();
});

test("parseSystemMediaCommand and dispatchSystemMediaCommand route all control actions", () => {
  const calls: string[] = [];
  const handlers: SystemMediaHandlers = {
    onPlay: () => calls.push("play"),
    onPause: () => calls.push("pause"),
    onPlayPause: () => calls.push("playPause"),
    onStop: () => calls.push("stop"),
    onNext: () => calls.push("next"),
    onSeekRelative: (s) => calls.push(`seek:${s}`),
    onSeekAbsolute: (s) => calls.push(`pos:${s}`),
    onSetVolume: (v) => calls.push(`vol:${v}`),
    onSetRate: (r) => calls.push(`rate:${r}`),
    onRaise: () => calls.push("raise"),
  };

  for (const raw of [
    `{"type":"play"}`,
    `{"type":"pause"}`,
    `{"type":"playPause"}`,
    `{"type":"next"}`,
    `{"type":"seek","offsetSeconds":10}`,
    `{"type":"setPosition","positionSeconds":42.5}`,
    `{"type":"setVolume","volume":65}`,
    `{"type":"setRate","rate":1.5}`,
    `{"type":"raise"}`,
    `{"type":"stop"}`,
  ]) {
    const cmd = parseSystemMediaCommand(raw);
    expect(cmd).not.toBeNull();
    if (cmd) dispatchSystemMediaCommand(cmd, handlers);
  }

  expect(calls).toEqual([
    "play",
    "pause",
    "playPause",
    "next",
    "seek:10",
    "pos:42.5",
    "vol:65",
    "rate:1.5",
    "raise",
    "stop",
  ]);
  expect(parseSystemMediaCommand("")).toBeNull();
  expect(parseSystemMediaCommand("{bad")).toBeNull();
  expect(parseSystemMediaCommand(`{"type":"unknown"}`)).toBeNull();
});

function noopHandlers(): SystemMediaHandlers {
  const noop = () => undefined;
  return {
    onPlay: noop,
    onPause: noop,
    onPlayPause: noop,
    onStop: noop,
    onNext: noop,
    onSeekRelative: noop,
    onSeekAbsolute: noop,
    onSetVolume: noop,
    onSetRate: noop,
  };
}

test("sharedSystemMedia exports the single global controller", () => {
  expect(typeof sharedSystemMedia.claim).toBe("function");
  expect(typeof sharedSystemMedia.sync).toBe("function");
  expect(typeof sharedSystemMedia.release).toBe("function");
});

test("createSystemMediaController manages power inhibition and deduplicates identical state updates", () => {
  const updates: string[] = [];
  let inhibitAcquires = 0;
  let inhibitReleases = 0;
  let stopped = 0;

  const backend: SystemMediaBackend = {
    start: () => false, // keep command loop off for synchronous unit test
    updateState: (json) => {
      updates.push(json);
      return true;
    },
    notifySeeked: () => true,
    stop: () => {
      stopped++;
      return true;
    },
    nextCommand: async () => "",
    acquireInhibit: () => {
      inhibitAcquires++;
      return true;
    },
    releaseInhibit: () => {
      inhibitReleases++;
      return true;
    },
  };

  const controller = createSystemMediaController(backend);
  const handlers = noopHandlers();

  controller.claim("video", handlers);
  const playing = buildSystemMediaSnapshot({
    item: { Id: "1", Name: "Movie", Type: "Movie" },
    server: SERVER,
    paused: false,
    loading: false,
    error: null,
    durationSeconds: 1000,
    positionSeconds: 10,
    rate: 1,
    volume: 100,
    muted: false,
    canGoNext: false,
  });

  controller.sync("video", playing);
  controller.sync("video", { ...playing, positionSeconds: 11 }); // same discrete state within 5s window
  expect(updates.length).toBe(1);
  expect(inhibitAcquires).toBe(1);
  expect(inhibitReleases).toBe(0);

  controller.sync("video", { ...playing, status: "paused" });
  expect(updates.length).toBe(2);
  expect(inhibitReleases).toBe(1);

  controller.sync("video", playing);
  expect(inhibitAcquires).toBe(2);

  controller.release("video");
  expect(inhibitReleases).toBe(2);
  expect(stopped).toBe(1);
});

test("music to video to music handover swaps handlers without stopping the backend", () => {
  let startCalls = 0;
  let stopCalls = 0;
  const updates: string[] = [];
  const backend: SystemMediaBackend = {
    start: () => {
      startCalls += 1;
      return false;
    },
    updateState: (json) => {
      updates.push(json);
      return true;
    },
    notifySeeked: () => true,
    stop: () => {
      stopCalls += 1;
      return true;
    },
    nextCommand: async () => "",
    acquireInhibit: () => true,
    releaseInhibit: () => true,
  };
  const controller = createSystemMediaController(backend);
  const musicHandlers = noopHandlers();
  const videoHandlers = noopHandlers();

  const music = buildSystemMediaSnapshot({
    item: { Id: "song-1", Name: "Song", Type: "MusicAlbum" },
    server: SERVER,
    paused: false,
    loading: false,
    error: null,
    durationSeconds: 200,
    positionSeconds: 10,
    rate: 1,
    volume: 100,
    muted: false,
    canGoNext: true,
  });
  const video = buildSystemMediaSnapshot({
    item: { Id: "ep-1", Name: "Episode", Type: "Episode" },
    server: SERVER,
    paused: false,
    loading: false,
    error: null,
    durationSeconds: 1000,
    positionSeconds: 20,
    rate: 1,
    volume: 100,
    muted: false,
    canGoNext: true,
  });

  controller.claim("music", musicHandlers);
  controller.sync("music", music);
  controller.claim("video", videoHandlers);
  controller.sync("video", video);
  controller.claim("music", musicHandlers);
  controller.sync("music", music);

  expect(controller.getActiveOwner()).toBe("music");
  expect(startCalls).toBe(1);
  expect(stopCalls).toBe(0);
  expect(updates.length).toBeGreaterThanOrEqual(3);
  expect(updates.some((json) => json.includes("Song"))).toBe(true);
  expect(updates.some((json) => json.includes("Episode"))).toBe(true);

  controller.release("video");
  expect(stopCalls).toBe(0);
  controller.release("music");
  expect(stopCalls).toBe(1);
});

test("command loop backs off when nextCommand resolves empty immediately", async () => {
  let commands = 0;
  const backend: SystemMediaBackend = {
    start: () => true,
    updateState: () => true,
    notifySeeked: () => true,
    stop: () => true,
    nextCommand: async () => {
      commands += 1;
      return "";
    },
    acquireInhibit: () => true,
    releaseInhibit: () => true,
  };
  const originalSetTimeout = globalThis.setTimeout;
  let pendingSleep: (() => void) | null = null;
  globalThis.setTimeout = ((handler: () => void) => {
    pendingSleep = handler;
    return 0;
  }) as unknown as typeof setTimeout;

  try {
    const controller = createSystemMediaController(backend);
    controller.claim("music", noopHandlers());
    await Promise.resolve();
    await Promise.resolve();

    expect(commands).toBe(1);
    expect(pendingSleep).not.toBeNull();

    pendingSleep!();
    pendingSleep = null;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(commands).toBe(2);
    expect(pendingSleep).not.toBeNull();

    controller.release("music");
    pendingSleep!();
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});
