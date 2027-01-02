import { PowerInhibit, SystemMedia } from "nexus-native";
import { buildImageUrl, type EmbyMediaItem } from "../../lib/emby/media";
import { resolveServerKind, type EmbyServerConfig } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import type { MusicQueueItem } from "../music/types";

export type SystemPlaybackStatus = "playing" | "paused" | "stopped";

export interface SystemMediaSnapshot {
  status: SystemPlaybackStatus;
  title: string;
  artist: string;
  album: string;
  artUrl: string;
  trackId: string;
  durationSeconds: number;
  positionSeconds: number;
  rate: number;
  volume: number;
  canGoNext: boolean;
  canGoPrevious: boolean;
  canSeek: boolean;
}

export type SystemMediaCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "playPause" }
  | { type: "stop" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "raise" }
  | { type: "quit" }
  | { type: "seek"; offsetSeconds: number }
  | { type: "setPosition"; positionSeconds: number }
  | { type: "setVolume"; volume: number }
  | { type: "setRate"; rate: number };

export interface SystemMediaHandlers {
  onPlay(): void;
  onPause(): void;
  onPlayPause(): void;
  onStop(): void;
  onNext(): void;
  onPrevious?(): void;
  onSeekRelative(offsetSeconds: number): void;
  onSeekAbsolute(positionSeconds: number): void;
  onSetVolume(volume: number): void;
  onSetRate(rate: number): void;
  onRaise?(): void;
}

export interface SystemMediaBackend {
  start(): boolean;
  updateState(payloadJson: string): boolean;
  notifySeeked(positionSeconds: number): boolean;
  stop(): boolean;
  nextCommand(timeoutMs: number): Promise<string>;
  acquireInhibit(reason: string): boolean;
  releaseInhibit(): boolean;
}

const DEFAULT_BACKEND: SystemMediaBackend = {
  start: () => SystemMedia.start(),
  updateState: (payloadJson) => SystemMedia.updateState(payloadJson),
  notifySeeked: (positionSeconds) => SystemMedia.notifySeeked(positionSeconds),
  stop: () => SystemMedia.stop(),
  nextCommand: (timeoutMs) => SystemMedia.nextCommand(timeoutMs),
  acquireInhibit: (reason) => PowerInhibit.acquire(reason),
  releaseInhibit: () => PowerInhibit.release(),
};

function formatEpisodePrefix(season?: number, episode?: number): string {
  const s = typeof season === "number" && season > 0 ? `S${String(season).padStart(2, "0")}` : "";
  const e = typeof episode === "number" && episode > 0 ? `E${String(episode).padStart(2, "0")}` : "";
  return `${s}${e}`;
}

export function buildSystemMediaSnapshot(input: {
  item: EmbyMediaItem | null;
  server: EmbyServerConfig | null;
  paused: boolean;
  loading: boolean;
  error: string | null;
  durationSeconds: number;
  positionSeconds: number;
  rate: number;
  volume: number;
  muted: boolean;
  canGoNext: boolean;
}): SystemMediaSnapshot {
  const { item, server } = input;
  if (!item || input.error) {
    return {
      status: "stopped",
      title: "",
      artist: "",
      album: "",
      artUrl: "",
      trackId: "",
      durationSeconds: 0,
      positionSeconds: 0,
      rate: 1,
      volume: 100,
      canGoNext: false,
      canGoPrevious: false,
      canSeek: false,
    };
  }

  const isEpisode = item.Type === "Episode";
  const prefix = isEpisode ? formatEpisodePrefix(item.ParentIndexNumber, item.IndexNumber) : "";
  const title = prefix ? `${prefix} · ${item.Name}` : item.Name;
  const artist = isEpisode
    ? (item.SeriesName ?? "")
    : (item.ProductionYear ? String(item.ProductionYear) : "");
  const album = isEpisode && typeof item.ParentIndexNumber === "number" && item.ParentIndexNumber > 0
    ? `Season ${item.ParentIndexNumber}`
    : "";

  let artUrl = "";
  if (server) {
    const serverKind = resolveServerKind(server);
    const baseUrl = resolveActiveRouteUrl(server);
    if (item.ImageTags?.Primary) {
      artUrl = buildImageUrl(baseUrl, item.Id, "Primary", item.ImageTags.Primary, 512, serverKind);
    } else if (item.SeriesId) {
      artUrl = buildImageUrl(baseUrl, item.SeriesId, "Primary", undefined, 512, serverKind);
    } else if (item.BackdropImageTags?.[0]) {
      artUrl = buildImageUrl(baseUrl, item.Id, "Backdrop", item.BackdropImageTags[0], 640, serverKind);
    }
  }

  const status: SystemPlaybackStatus = input.paused || input.loading ? "paused" : "playing";
  const durationSeconds = Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
    ? input.durationSeconds
    : 0;
  const positionSeconds = Number.isFinite(input.positionSeconds) && input.positionSeconds > 0
    ? input.positionSeconds
    : 0;

  return {
    status,
    title,
    artist,
    album,
    artUrl,
    trackId: item.Id,
    durationSeconds,
    positionSeconds,
    rate: Number.isFinite(input.rate) && input.rate > 0 ? input.rate : 1,
    volume: input.muted ? 0 : Math.max(0, Math.min(150, input.volume)),
    canGoNext: input.canGoNext,
    canGoPrevious: false,
    canSeek: durationSeconds > 0,
  };
}

export interface MusicSystemMediaInput {
  track: MusicQueueItem | null;
  server: EmbyServerConfig | null;
  status?: SystemPlaybackStatus;
  paused?: boolean;
  loading?: boolean;
  error?: string | null;
  durationSeconds?: number;
  positionSeconds?: number;
  volume: number;
  muted?: boolean;
  canGoNext?: boolean;
  canGoPrevious?: boolean;
}

export function buildMusicSystemMediaSnapshot(input: MusicSystemMediaInput): SystemMediaSnapshot {
  const { track, server } = input;
  if (!track || input.error) {
    return {
      status: "stopped",
      title: "",
      artist: "",
      album: "",
      artUrl: "",
      trackId: "",
      durationSeconds: 0,
      positionSeconds: 0,
      rate: 1,
      volume: 100,
      canGoNext: false,
      canGoPrevious: false,
      canSeek: false,
    };
  }

  let artUrl = "";
  if (server) {
    const serverKind = resolveServerKind(server);
    const baseUrl = resolveActiveRouteUrl(server);
    const tag = track.albumPrimaryImageTag ?? track.imageTag;
    const artItemId = track.albumId || track.itemId;
    if (artItemId && (tag || track.albumId)) {
      artUrl = buildImageUrl(baseUrl, artItemId, "Primary", tag, 512, serverKind);
    }
  }

  const status: SystemPlaybackStatus =
    input.status === "playing" || input.status === "paused" || input.status === "stopped"
      ? input.status
      : input.paused || input.loading
        ? "paused"
        : "playing";
  const rawDuration =
    typeof input.durationSeconds === "number" && Number.isFinite(input.durationSeconds)
      ? input.durationSeconds
      : track.durationSeconds;
  const durationSeconds = rawDuration > 0 ? rawDuration : 0;
  const rawPosition =
    typeof input.positionSeconds === "number" && Number.isFinite(input.positionSeconds)
      ? input.positionSeconds
      : 0;
  const positionSeconds = rawPosition > 0 ? rawPosition : 0;
  const artist = track.artists
    .filter((name) => typeof name === "string" && name.trim().length > 0)
    .join(", ");

  return {
    status,
    title: track.name,
    artist,
    album: track.albumName ?? "",
    artUrl,
    trackId: track.itemId,
    durationSeconds,
    positionSeconds,
    rate: 1,
    volume: input.muted ? 0 : Math.max(0, Math.min(150, input.volume)),
    canGoNext: Boolean(input.canGoNext),
    canGoPrevious: Boolean(input.canGoPrevious),
    canSeek: durationSeconds > 0,
  };
}

export function parseSystemMediaCommand(raw: string): SystemMediaCommand | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj.type !== "string") return null;
    switch (obj.type) {
      case "play":
      case "pause":
      case "playPause":
      case "stop":
      case "next":
      case "previous":
      case "raise":
      case "quit":
        return { type: obj.type };
      case "seek":
        return typeof obj.offsetSeconds === "number" && Number.isFinite(obj.offsetSeconds)
          ? { type: "seek", offsetSeconds: obj.offsetSeconds }
          : null;
      case "setPosition":
        return typeof obj.positionSeconds === "number" && Number.isFinite(obj.positionSeconds)
          ? { type: "setPosition", positionSeconds: obj.positionSeconds }
          : null;
      case "setVolume":
        return typeof obj.volume === "number" && Number.isFinite(obj.volume)
          ? { type: "setVolume", volume: obj.volume }
          : null;
      case "setRate":
        return typeof obj.rate === "number" && Number.isFinite(obj.rate)
          ? { type: "setRate", rate: obj.rate }
          : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function dispatchSystemMediaCommand(
  cmd: SystemMediaCommand,
  handlers: SystemMediaHandlers,
): void {
  switch (cmd.type) {
    case "play":
      handlers.onPlay();
      break;
    case "pause":
      handlers.onPause();
      break;
    case "playPause":
      handlers.onPlayPause();
      break;
    case "stop":
      handlers.onStop();
      break;
    case "next":
      handlers.onNext();
      break;
    case "previous":
      handlers.onPrevious?.();
      break;
    case "seek":
      handlers.onSeekRelative(cmd.offsetSeconds);
      break;
    case "setPosition":
      handlers.onSeekAbsolute(cmd.positionSeconds);
      break;
    case "setVolume":
      handlers.onSetVolume(cmd.volume);
      break;
    case "setRate":
      handlers.onSetRate(cmd.rate);
      break;
    case "raise":
      handlers.onRaise?.();
      break;
    case "quit":
      handlers.onStop();
      break;
  }
}

function discreteFingerprint(s: SystemMediaSnapshot): string {
  return JSON.stringify([
    s.status,
    s.title,
    s.artist,
    s.album,
    s.artUrl,
    s.trackId,
    Math.round(s.durationSeconds),
    Math.round(s.rate * 100),
    Math.round(s.volume),
    s.canGoNext,
    s.canGoPrevious,
    s.canSeek,
  ]);
}

export type SystemMediaOwner = "video" | "music";

export interface SystemMediaController {
  claim(owner: SystemMediaOwner, handlers: SystemMediaHandlers): void;
  sync(owner: SystemMediaOwner, snapshot: SystemMediaSnapshot): void;
  notifySeeked(owner: SystemMediaOwner, positionSeconds: number): void;
  release(owner: SystemMediaOwner): void;
  getActiveOwner(): SystemMediaOwner | null;
}

const EMPTY_COMMAND_FAST_MS = 50;
const EMPTY_COMMAND_BACKOFF_MS = 150;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSystemMediaController(
  backend: SystemMediaBackend = DEFAULT_BACKEND,
): SystemMediaController {
  const handlersByOwner = new Map<SystemMediaOwner, SystemMediaHandlers>();
  const snapshotsByOwner = new Map<SystemMediaOwner, SystemMediaSnapshot>();
  let activeOwner: SystemMediaOwner | null = null;
  let active = false;
  let loopRunning = false;
  let inhibitHeld = false;
  let lastFingerprint: string | null = null;
  let lastPositionSyncMs = 0;

  function activeHandlers(): SystemMediaHandlers | null {
    if (!activeOwner) return null;
    return handlersByOwner.get(activeOwner) ?? null;
  }

  async function runCommandLoop(): Promise<void> {
    if (loopRunning) return;
    loopRunning = true;
    try {
      while (active) {
        const startedAt = Date.now();
        let raw: string;
        try {
          raw = await backend.nextCommand(500);
        } catch {
          if (!active) break;
          await sleep(EMPTY_COMMAND_BACKOFF_MS);
          continue;
        }
        if (!active) break;
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (!trimmed) {
          if (Date.now() - startedAt < EMPTY_COMMAND_FAST_MS) {
            await sleep(EMPTY_COMMAND_BACKOFF_MS);
          }
          continue;
        }
        const cmd = parseSystemMediaCommand(trimmed);
        if (cmd) {
          const handlers = activeHandlers();
          if (handlers) dispatchSystemMediaCommand(cmd, handlers);
        }
      }
    } finally {
      loopRunning = false;
    }
  }

  function ensureStarted(): void {
    if (active) return;
    active = true;
    lastFingerprint = null;
    lastPositionSyncMs = 0;
    const started = backend.start();
    if (started) {
      void runCommandLoop();
    }
  }

  function pushSnapshot(owner: SystemMediaOwner, snapshot: SystemMediaSnapshot): void {
    if (!active || activeOwner !== owner) return;
    const wantInhibit = snapshot.status === "playing";
    if (wantInhibit && !inhibitHeld) {
      inhibitHeld = backend.acquireInhibit(
        owner === "video" ? "Playing video" : "Playing music",
      );
    } else if (!wantInhibit && inhibitHeld) {
      backend.releaseInhibit();
      inhibitHeld = false;
    }

    const fp = discreteFingerprint(snapshot);
    const now = Date.now();
    const shouldPush = fp !== lastFingerprint || now - lastPositionSyncMs >= 5000;
    if (!shouldPush) return;
    lastFingerprint = fp;
    lastPositionSyncMs = now;
    backend.updateState(JSON.stringify(snapshot));
  }

  function activateOwner(owner: SystemMediaOwner, previousOwner: SystemMediaOwner | null): void {
    activeOwner = owner;
    lastFingerprint = null;
    lastPositionSyncMs = 0;
    if (previousOwner !== null && previousOwner !== owner) {
      const snapshot = snapshotsByOwner.get(owner);
      if (snapshot) pushSnapshot(owner, snapshot);
    }
  }

  return {
    claim(owner, handlers) {
      const existing = handlersByOwner.get(owner);
      handlersByOwner.set(owner, handlers);
      if (active && activeOwner === owner) {
        if (existing === handlers) return;
        return;
      }
      const previousOwner = activeOwner;
      const wasActive = active;
      ensureStarted();
      activateOwner(owner, wasActive ? previousOwner : null);
    },

    sync(owner, snapshot) {
      snapshotsByOwner.set(owner, snapshot);
      pushSnapshot(owner, snapshot);
    },

    notifySeeked(owner, positionSeconds) {
      if (!active || activeOwner !== owner) return;
      lastPositionSyncMs = Date.now();
      backend.notifySeeked(positionSeconds);
    },

    release(owner) {
      handlersByOwner.delete(owner);
      if (activeOwner !== owner) return;
      const remaining = Array.from(handlersByOwner.keys());
      if (remaining.length > 0) {
        const fallback = remaining[remaining.length - 1];
        activateOwner(fallback, owner);
        return;
      }
      activeOwner = null;
      if (!active && !inhibitHeld) return;
      active = false;
      lastFingerprint = null;
      lastPositionSyncMs = 0;
      if (inhibitHeld) {
        backend.releaseInhibit();
        inhibitHeld = false;
      }
      backend.stop();
    },

    getActiveOwner() {
      return activeOwner;
    },
  };
}

export const sharedSystemMedia: SystemMediaController = createSystemMediaController();
