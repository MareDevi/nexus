import { nextSession, record } from "../../lib/diagnostics";
import { signal } from "nsh";
import { SecretStore } from "nexus-native";
import type { EmbyMediaItem, EmbySessionAuth } from "../../lib/emby/media";
import {
  createPlaybackReporter,
  fetchPlaybackInfo,
  PlaybackHttpError,
  resolvePlaybackPlan,
  type PlaybackReporter,
  type PlaybackSelection,
  type ResolvedChapter,
  type ResolvedPlaybackPlan,
} from "../../lib/emby/playback";
import { activeServer, deviceIdSignal, deviceNameSignal } from "../../lib/emby/store";
import type { MpvStateEvent, MpvStatsEvent, MpvTrackItem } from "./MpvSurface";

export const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0] as const;

export const playbackDiagnosticId = signal(0);
export const playerPlan = signal<ResolvedPlaybackPlan | null>(null);
export const playerLoading = signal<boolean>(false);
export const playerError = signal<string | null>(null);

export const playerPosition = signal<number>(0);
export const playerDuration = signal<number>(0);
export const playerPaused = signal<boolean>(false);
export const playerEof = signal<boolean>(false);
export const playerBuffering = signal<boolean>(false);
export const playerBufferPercent = signal<number>(0);
export const playerCacheDuration = signal<number>(0);
export const playerVolume = signal<number>(100);
export const playerMuted = signal<boolean>(false);
export const playerSpeed = signal<number>(1.0);

export const playerTracks = signal<MpvTrackItem[]>([]);
export const playerStats = signal<MpvStatsEvent | null>(null);
export const playerStatsVisible = signal<boolean>(false);

export const playerSelectedAudioId = signal<number | null>(null);
export const playerSelectedSubId = signal<string>("no");

export const playerOsdVisible = signal<boolean>(true);
export const playerPointerInOsd = signal<boolean>(false);
export const playerActivePopover = signal<"tracks" | "speed" | null>(null);

let activeReporter: PlaybackReporter | null = null;
let osdHideTimer: ReturnType<typeof setTimeout> | null = null;

export function formatPlaybackClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function findActiveChapter(
  chapters: ResolvedChapter[],
  positionSeconds: number,
): ResolvedChapter | null {
  if (chapters.length === 0) return null;
  let current: ResolvedChapter | null = null;
  for (const ch of chapters) {
    if (ch.startSeconds <= positionSeconds + 0.5) {
      current = ch;
    } else {
      break;
    }
  }
  return current ?? chapters[0] ?? null;
}

export function formatResolutionTag(width: number, height: number): string {
  if (height >= 2000 || width >= 3800) return "4K";
  if (height >= 1400) return "1440p";
  if (height >= 1000) return "1080p";
  if (height >= 700) return "720p";
  if (width > 0 && height > 0) return `${width}×${height}`;
  return "";
}

export function formatCacheSizeMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}

export function clearOsdHideTimer(): void {
  if (osdHideTimer !== null) {
    clearTimeout(osdHideTimer);
    osdHideTimer = null;
  }
}

/**
 * Vibe Design Tips 025: wake OSD on pointer/key activity and auto-fade after 2.5s
 * unless the cursor is over OSD controls, a Popover is open, or playback is paused.
 */
export function pokePlayerOsd(delayMs = 2500): void {
  playerOsdVisible.set(true);
  clearOsdHideTimer();
  osdHideTimer = setTimeout(() => {
    osdHideTimer = null;
    if (playerPointerInOsd() || playerActivePopover() !== null || playerPaused()) {
      return;
    }
    playerOsdVisible.set(false);
  }, delayMs);
}

export function setPointerInOsd(inside: boolean): void {
  playerPointerInOsd.set(inside);
  if (inside) {
    playerOsdVisible.set(true);
    clearOsdHideTimer();
  } else {
    pokePlayerOsd();
  }
}

export function setActivePlayerPopover(popover: "tracks" | "speed" | null): void {
  playerActivePopover.set(popover);
  if (popover !== null) {
    playerOsdVisible.set(true);
    clearOsdHideTimer();
  } else {
    pokePlayerOsd();
  }
}

function currentSession(): EmbySessionAuth | null {
  const srv = activeServer();
  if (!srv) return null;
  const token = SecretStore.getSecret(`emby:${srv.id}`);
  if (!token) return null;
  return {
    url: srv.url,
    userId: srv.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  };
}

export function applyMpvState(ev: MpvStateEvent): void {
  playerPosition.set(ev.position);
  if (ev.duration > 0) {
    playerDuration.set(ev.duration);
  }
  const prevPaused = playerPaused();
  playerPaused.set(ev.paused);
  playerEof.set(ev.eof);
  playerBuffering.set(ev.buffering);
  playerBufferPercent.set(ev.bufferPercent);
  playerCacheDuration.set(ev.cacheDuration);
  playerVolume.set(ev.volume);
  playerMuted.set(ev.muted);
  playerSpeed.set(ev.speed);

  if (prevPaused !== ev.paused) {
    void activeReporter?.reportEvent(ev.paused ? "Pause" : "Unpause");
    if (ev.paused) {
      playerOsdVisible.set(true);
      clearOsdHideTimer();
    } else {
      pokePlayerOsd();
    }
  }
}

export function applyMpvTracks(tracks: MpvTrackItem[]): void {
  playerTracks.set(tracks);
  const selectedAudio = tracks.find((t) => t.type === "audio" && t.selected);
  if (selectedAudio) {
    playerSelectedAudioId.set(selectedAudio.id);
  }
  const selectedSub = tracks.find((t) => t.type === "sub" && t.selected);
  playerSelectedSubId.set(selectedSub ? String(selectedSub.id) : "no");
}

export function reportDiscretePlayerEvent(eventName: string): void {
  void activeReporter?.reportEvent(eventName);
}

let playbackGeneration = 0;

export async function startPlaybackSession(
  item: EmbyMediaItem,
  selection?: PlaybackSelection,
): Promise<ResolvedPlaybackPlan | null> {
  const sid = nextSession();
  const begin = Date.now();
  const generation = ++playbackGeneration;
  await clearPlaybackSession(generation);
  if (generation !== playbackGeneration) return null;
  playbackDiagnosticId.set(sid);
  record("playback.prepare", sid);

  const session = currentSession();
  if (!session) {
    record("playback.failed", sid);
    playerError.set("未连接到 Emby 服务器，无法开始播放");
    return null;
  }

  playerLoading.set(true);
  playerError.set(null);
  playerStats.set(null);
  playerStatsVisible.set(false);
  playerTracks.set([]);
  playerActivePopover.set(null);
  playerOsdVisible.set(true);

  try {
    const startTicks = selection?.fromStart
      ? 0
      : (item.UserData?.PlaybackPositionTicks ?? 0);
    let http: number | undefined;
    const playbackInfo = await fetchPlaybackInfo(session, item.Id, {
      mediaSourceId: selection?.sourceId,
      startTimeTicks: startTicks,
    }).catch((error) => {
      if (error instanceof PlaybackHttpError) http = error.status;
      return null;
    });
    if (generation !== playbackGeneration) return null;
    record(playbackInfo ? "playback.info" : "playback.fallback", sid, { http, ms: Math.max(0, Date.now() - begin) });

    const plan = resolvePlaybackPlan(session, item, playbackInfo, selection);
    playerPlan.set(plan);
    playerPosition.set(plan.startSeconds);
    playerDuration.set(plan.durationSeconds);
    playerPaused.set(false);
    playerEof.set(false);
    playerBuffering.set(true);
    playerSelectedAudioId.set(plan.initialAudioMpvId);
    playerSelectedSubId.set(plan.initialSubtitleMpvId);

    const reporter = createPlaybackReporter(
      session,
      plan,
      () => {
        const audioId = playerSelectedAudioId();
        const subId = playerSelectedSubId();
        const matchedAudio = plan.audioTracks.find((t) => t.mpvId === audioId);
        const matchedSub =
          subId !== "no"
            ? plan.subtitleTracks.find((t) => String(t.mpvId) === subId)
            : undefined;
        return {
          positionSeconds: playerPosition(),
          paused: playerPaused(),
          muted: playerMuted(),
          volume: playerVolume(),
          audioStreamIndex: matchedAudio?.embyIndex ?? plan.initialAudioEmbyIndex,
          subtitleStreamIndex:
            subId === "no" ? -1 : (matchedSub?.embyIndex ?? plan.initialSubtitleEmbyIndex),
        };
      },
      { intervalMs: 10_000, observe: (code, fields) => record(code, sid, fields) },
    );

    activeReporter = reporter;
    void reporter.start();
    pokePlayerOsd();
    return plan;
  } catch (err) {
    record("playback.failed", sid);
    playerError.set(err instanceof Error ? err.message : "准备播放会话失败");
    return null;
  } finally {
    if (generation === playbackGeneration) playerLoading.set(false);
  }
}

export function stopPlaybackSession(): Promise<void> {
  return clearPlaybackSession(++playbackGeneration);
}

async function clearPlaybackSession(generation: number): Promise<void> {
  clearOsdHideTimer();
  const reporter = activeReporter;
  activeReporter = null;
  if (reporter) {
    await reporter.stop();
  }
  if (generation !== playbackGeneration) return;
  playerLoading.set(false);
  playerPlan.set(null);
  playerError.set(null);
  playerBuffering.set(false);
  playerActivePopover.set(null);
  playerPointerInOsd.set(false);
}

export type PlayerShortcutAction =
  | { type: "togglePause" }
  | { type: "seekRelative"; seconds: number }
  | { type: "volumeDelta"; delta: number }
  | { type: "toggleMute" }
  | { type: "toggleFullscreen" }
  | { type: "toggleStats" }
  | { type: "escape" };

export function resolvePlayerShortcut(key: string): PlayerShortcutAction | null {
  switch (key) {
    case " ":
    case "Spacebar":
    case "k":
    case "K":
      return { type: "togglePause" };
    case "ArrowLeft":
      return { type: "seekRelative", seconds: -10 };
    case "ArrowRight":
      return { type: "seekRelative", seconds: 10 };
    case "ArrowUp":
      return { type: "volumeDelta", delta: 5 };
    case "ArrowDown":
      return { type: "volumeDelta", delta: -5 };
    case "m":
    case "M":
      return { type: "toggleMute" };
    case "f":
    case "F":
      return { type: "toggleFullscreen" };
    case "i":
    case "I":
      return { type: "toggleStats" };
    case "Escape":
      return { type: "escape" };
    default:
      return null;
  }
}
