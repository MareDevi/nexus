import { nextSession, record } from "../../lib/diagnostics";
import { extractErrorInfo } from "../../lib/logger";
import { t } from "nsh/i18n";
import { signal } from "nsh";
import {
  fetchSeriesEpisodes,
  type EmbyMediaItem,
  type EmbySessionAuth,
} from "../../lib/emby/media";
import {
  createPlaybackReporter,
  extractSkipSegmentsFromChapters,
  fetchPlaybackInfo,
  fetchSkipSegments,
  findActiveSkipSegment,
  findNextEpisode,
  PlaybackHttpError,
  resolvePlaybackPlan,
  type PlaybackReporter,
  type PlaybackSelection,
  type ResolvedChapter,
  type ResolvedPlaybackPlan,
  type SkipSegment,
} from "../../lib/emby/playback";
import { activeServer, savedServers, serverToken, deviceIdSignal, deviceNameSignal } from "../../lib/emby/store";
import { resolveServerKind } from "../../lib/emby/types";
import {
  getRouteMetrics,
  normalizeServerRoutes,
  probeRoute,
  probeServerRoutes,
  recordRoutePlaybackFailure,
  resolveActiveRoute,
  rewriteUrlBase,
  selectBestRoute,
  setActiveRouteForServer,
} from "../../lib/mediabrowser/routes";
import {
  scrobblePlaybackEvent,
  syncPlaybackProgressToTrackers,
  trackerAutoSyncThreshold,
} from "../../lib/trackers/store";
import { detailEpisodes } from "../media/store";
import type { MpvStateEvent, MpvStatsEvent, MpvTrackItem } from "./MpvSurface";
import {
  clearPreloadedNext,
  consumePreloadedNext,
  createNativeTransportHooks,
  prepareNextEpisodePreload,
  releaseTransportStream,
  shouldTriggerNextPreload,
} from "./preload";
import {
  playbackAutoPlayNext,
  playbackCountdownSeconds,
  playbackNoticeSeconds,
  playbackSkipIntroEnabled,
} from "./preferences";

export const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0] as const;

export const playbackDiagnosticId = signal(0);
export const playerCurrentItem = signal<EmbyMediaItem | null>(null);
export const playerPlan = signal<ResolvedPlaybackPlan | null>(null);
export const playerLoading = signal<boolean>(false);
export const playerError = signal<string | null>(null);
export const playerSkipSegments = signal<SkipSegment[]>([]);
export const playerDismissedSkipKey = signal<string | null>(null);
export const playerNextEpisode = signal<EmbyMediaItem | null>(null);
export const playerNextCountdown = signal<number | null>(null);
export const playerNextDismissed = signal<boolean>(false);

export const playerScrubPreview = signal<number | null>(null);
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
export const playerActivePopover = signal<"tracks" | "speed" | "shaders" | "routes" | "danmaku" | null>(null);
export const playerRouteSwitching = signal<boolean>(false);

let activeReporter: PlaybackReporter | null = null;
let activeTransportStreamId: string | null = null;
let osdHideTimer: ReturnType<typeof setTimeout> | null = null;
let nextEpisodeTimer: ReturnType<typeof setInterval> | null = null;
let trackerSyncedForSession = false;
let endingSession = false;
let lastSample: { position: number; time: number } | null = null;

export function notePlayerSeek(): void {
  lastSample = null;
  if (playerDuration() - playerPosition() > playbackNoticeSeconds()) {
    clearNextEpisodeTimer();
    playerNextCountdown.set(null);
  }
}

export function skipSegmentKey(seg: SkipSegment): string {
  return `${seg.kind}:${Math.round(seg.startSeconds)}-${Math.round(seg.endSeconds)}`;
}

export function activeVisibleSkipSegment(positionSeconds: number): SkipSegment | null {
  if (!playbackSkipIntroEnabled()) return null;
  const seg = findActiveSkipSegment(playerSkipSegments(), positionSeconds);
  if (!seg) return null;
  if (playerDismissedSkipKey() === skipSegmentKey(seg)) return null;
  return seg;
}

export function dismissSkipSegment(seg: SkipSegment): void {
  playerDismissedSkipKey.set(skipSegmentKey(seg));
}

export function clearNextEpisodeTimer(): void {
  if (nextEpisodeTimer !== null) {
    clearInterval(nextEpisodeTimer);
    nextEpisodeTimer = null;
  }
}

export function dismissNextEpisodeCountdown(): void {
  clearNextEpisodeTimer();
  playerNextCountdown.set(null);
  playerNextDismissed.set(true);
}

export async function playNextEpisodeNow(): Promise<void> {
  const next = playerNextEpisode();
  clearNextEpisodeTimer();
  playerNextCountdown.set(null);
  if (!next || endingSession || playerError()) return;
  await startPlaybackSession(next, { fromStart: true });
}

function startNextEpisodeCountdownIfNeeded(): void {
  if (nextEpisodeTimer !== null || playerNextDismissed() || !playbackAutoPlayNext()) return;
  if (!playerNextEpisode()) return;

  const generation = playbackGeneration;
  let initial = playbackCountdownSeconds();
  let notice = playbackNoticeSeconds();
  let remainingMs = initial * 1000;
  let lastTick = Date.now();
  playerNextCountdown.set(initial);
  nextEpisodeTimer = setInterval(() => {
    if (generation !== playbackGeneration) return;
    if (playerError() || !playbackAutoPlayNext() || playerDuration() <= playbackNoticeSeconds() ||
        playerDuration() - playerPosition() > playbackNoticeSeconds()) {
      clearNextEpisodeTimer();
      playerNextCountdown.set(null);
      return;
    }
    const now = Date.now();
    const elapsed = Math.max(0, now - lastTick);
    lastTick = now;
    if (initial !== playbackCountdownSeconds() || notice !== playbackNoticeSeconds()) {
      initial = playbackCountdownSeconds();
      notice = playbackNoticeSeconds();
      remainingMs = initial * 1000;
      playerNextCountdown.set(initial);
      return;
    }
    if (playerPaused() || playerBuffering() || playerScrubPreview() !== null) return;
    remainingMs -= elapsed;
    if (remainingMs <= 0) void playNextEpisodeNow();
    else playerNextCountdown.set(Math.ceil(remainingMs / 1000));
  }, 100);
}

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
    if (osdFocused || playerPointerInOsd() || playerActivePopover() !== null || playerPaused() || playerScrubPreview() !== null) {
      return;
    }
    playerOsdVisible.set(false);
  }, delayMs);
}

let osdFocused = false;
const osdHoveredRegions = new Set<string>();

export function hasMeaningfulPointerMove(
  prev: { x: number; y: number } | null,
  next: { x: number; y: number },
  threshold = 2,
): boolean {
  if (!prev) return true;
  return Math.hypot(next.x - prev.x, next.y - prev.y) >= threshold;
}

export function resetOsdInteractionState(): void {
  osdHoveredRegions.clear();
  playerPointerInOsd.set(false);
  osdFocused = false;
}

export function setOsdFocus(focused: boolean): void {
  osdFocused = focused;
  if (!endingSession) pokePlayerOsd();
}

export function clearOsdHoverRegion(region: string): void {
  if (!osdHoveredRegions.delete(region)) return;
  if (osdHoveredRegions.size === 0) {
    playerPointerInOsd.set(false);
  }
}

export function setPointerInOsd(inside: boolean, region = "default"): void {
  if (inside) {
    osdHoveredRegions.add(region);
    playerPointerInOsd.set(true);
    playerOsdVisible.set(true);
    clearOsdHideTimer();
  } else {
    if (!osdHoveredRegions.delete(region)) return;
    if (osdHoveredRegions.size === 0) {
      playerPointerInOsd.set(false);
      if (!endingSession) pokePlayerOsd();
    }
  }
}

export function setActivePlayerPopover(popover: "tracks" | "speed" | "shaders" | "routes" | "danmaku" | null): void {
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
  const token = serverToken(srv);
  if (!token) return null;
  return {
    kind: resolveServerKind(srv),
    url: srv.url,
    userId: srv.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  };
}

export function applyMpvState(ev: MpvStateEvent): void {
  if (endingSession || !playerPlan() || playerError() || ev.diagnosticId !== playbackDiagnosticId()) return;
  const wasEof = playerEof();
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
    const activeItem = playerCurrentItem();
    if (activeItem && ev.duration > 0) {
      const pct = Math.max(0, Math.min(100, (ev.position / ev.duration) * 100));
      void scrobblePlaybackEvent(ev.paused ? "pause" : "start", activeItem, pct);
    }
    if (ev.paused) {
      playerOsdVisible.set(true);
      clearOsdHideTimer();
    } else {
      pokePlayerOsd();
    }
  }

  const item = playerCurrentItem();
  const now = Date.now();
  const held = ev.paused || ev.buffering || playerScrubPreview() !== null;
  const previous = lastSample;
  lastSample = held ? null : { position: ev.position, time: now };
  if (!held && previous && item && !trackerSyncedForSession && ev.duration > 0) {
    const threshold = ev.duration * trackerAutoSyncThreshold() / 100;
    const elapsed = Math.max(0, now - previous.time) / 1000;
    if (previous.position < threshold && ev.position >= threshold &&
        ev.position - previous.position <= elapsed * ev.speed + 1) {
      trackerSyncedForSession = true;
      void syncPlaybackProgressToTrackers(item, ev.position / ev.duration);
    }
  }

  if (!playbackAutoPlayNext() || playerNextDismissed() || ev.eof) {
    clearNextEpisodeTimer();
    playerNextCountdown.set(null);
    if (ev.eof && !wasEof && !held && playbackAutoPlayNext() && !playerNextDismissed()) {
      void playNextEpisodeNow();
    }
  } else if (ev.duration <= playbackNoticeSeconds() || ev.duration - ev.position > playbackNoticeSeconds()) {
    clearNextEpisodeTimer();
    playerNextCountdown.set(null);
  } else if (!held) {
    startNextEpisodeCountdownIfNeeded();
  }

  const nextEp = playerNextEpisode();
  if (
    nextEp &&
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: ev.paused,
      hasError: Boolean(playerError()),
      durationSeconds: ev.duration,
      positionSeconds: ev.position,
      cacheDurationSeconds: ev.cacheDuration,
    })
  ) {
    const sess = currentSession();
    if (sess) {
      void prepareNextEpisodePreload(sess, nextEp, createNativeTransportHooks());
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

export function rewritePlanForRoute(
  plan: ResolvedPlaybackPlan,
  fromBaseUrl: string,
  toBaseUrl: string,
  resumeSeconds: number,
): ResolvedPlaybackPlan {
  return {
    ...plan,
    streamUrl: rewriteUrlBase(plan.streamUrl, fromBaseUrl, toBaseUrl),
    startSeconds: Math.max(0, resumeSeconds),
    externalSubtitles: plan.externalSubtitles.map((sub) => ({
      ...sub,
      url: rewriteUrlBase(sub.url, fromBaseUrl, toBaseUrl),
    })),
  };
}

/**
 * Switches the active playback route while strictly preserving the logical
 * viewing session (activeReporter & trackerSyncedForSession stay intact).
 */
export async function switchPlaybackRoute(
  targetRouteId?: string,
  options?: { reason?: "auto" | "manual"; failureDetail?: string },
): Promise<{ ok: boolean; routeName?: string; error?: string }> {
  const plan = playerPlan();
  const active = activeServer();
  if (!plan || !active || endingSession || playerRouteSwitching()) {
    return { ok: false };
  }
  const baseServer = savedServers().find((s) => s.id === active.id) ?? active;
  const routes = normalizeServerRoutes(baseServer);
  if (routes.length < 2) {
    return { ok: false };
  }

  const currentRoute = resolveActiveRoute(baseServer);
  const isAuto = options?.reason !== "manual" && !targetRouteId;

  playerRouteSwitching.set(true);
  try {
    if (isAuto) {
      recordRoutePlaybackFailure(
        baseServer.id,
        currentRoute.id,
        options?.failureDetail ?? "playbackFailure",
      );
    }

    let nextRoute = targetRouteId
      ? routes.find((r) => r.id === targetRouteId) ?? null
      : null;

    if (nextRoute) {
      const existingMetrics = getRouteMetrics(baseServer.id, nextRoute.id);
      if (!existingMetrics?.verified) {
        const probed = await probeRoute(baseServer, nextRoute);
        if (!probed.ok) {
          return {
            ok: false,
            error: probed.identityMismatch ? "identityMismatch" : (probed.metrics.lastError ?? "unreachable"),
          };
        }
      }
    } else {
      await probeServerRoutes(baseServer, { forceSwitch: false });
      nextRoute = selectBestRoute(baseServer, {
        excludeRouteId: currentRoute.id,
        requireVerified: true,
      });
    }

    if (!nextRoute || nextRoute.id === currentRoute.id) {
      return { ok: false };
    }

    const resumeAt = Math.max(0, playerPosition());
    clearPreloadedNext();
    setActiveRouteForServer(baseServer.id, nextRoute.id, { auto: isAuto });
    const nextPlan = rewritePlanForRoute(plan, currentRoute.url, nextRoute.url, resumeAt);
    playerError.set(null);
    playerBuffering.set(true);
    playerPlan.set(nextPlan);
    record("playback.fallback", playbackDiagnosticId(), {
      position: Math.round(resumeAt),
    });
    return { ok: true, routeName: nextRoute.name };
  } finally {
    playerRouteSwitching.set(false);
  }
}

export function reportDiscretePlayerEvent(eventName: string): void {
  void activeReporter?.reportEvent(eventName);
}

let playbackGeneration = 0;

export async function startPlaybackSession(
  item: EmbyMediaItem,
  selection?: PlaybackSelection,
): Promise<ResolvedPlaybackPlan | null> {
  const preloaded = selection?.fromStart ? consumePreloadedNext(item.Id) : null;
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
    playerError.set(t("player.startingError"));
    return null;
  }

  playerLoading.set(true);
  playerCurrentItem.set(item);
  playerError.set(null);
  playerStats.set(null);
  playerStatsVisible.set(false);
  playerTracks.set([]);
  playerActivePopover.set(null);
  playerOsdVisible.set(true);
  playerSkipSegments.set([]);
  playerDismissedSkipKey.set(null);
  playerNextEpisode.set(null);
  playerNextCountdown.set(null);
  playerNextDismissed.set(false);
  trackerSyncedForSession = false;

  try {
    let plan: ResolvedPlaybackPlan;
    if (preloaded) {
      plan = preloaded.plan;
      activeTransportStreamId = preloaded.transportStreamId ?? null;
      record("playback.info", sid, { ms: 0 });
    } else {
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
      plan = resolvePlaybackPlan(session, item, playbackInfo, selection);
    }

    endingSession = false;
    playerPlan.set(plan);
    playerSkipSegments.set(
      preloaded && preloaded.skipSegments.length > 0
        ? preloaded.skipSegments
        : extractSkipSegmentsFromChapters(plan.chapters, plan.durationSeconds),
    );
    playerPosition.set(plan.startSeconds);
    playerDuration.set(plan.durationSeconds);
    playerPaused.set(false);
    playerEof.set(false);
    playerBuffering.set(true);
    playerSelectedAudioId.set(plan.initialAudioMpvId);
    playerSelectedSubId.set(plan.initialSubtitleMpvId);

    // Best-effort MediaSegments / Intro Skipper segments (merges with chapter heuristics)
    if (item.Type === "Episode") {
      if (!preloaded || preloaded.skipSegments.length === 0) {
        void fetchSkipSegments(session, item.Id).then((remoteSegs) => {
          if (generation !== playbackGeneration || remoteSegs.length === 0) return;
          playerSkipSegments.set(remoteSegs);
        });
      }

      // Resolve next episode for auto-play countdown
      if (item.SeriesId) {
        const cachedEps = detailEpisodes();
        const immediateNext =
          cachedEps.length > 0 && cachedEps[0]?.SeriesId === item.SeriesId
            ? findNextEpisode(cachedEps, item)
            : null;
        if (immediateNext) {
          playerNextEpisode.set(immediateNext);
        } else {
          void fetchSeriesEpisodes(session, item.SeriesId)
            .then((eps) => {
              if (generation !== playbackGeneration) return;
              playerNextEpisode.set(findNextEpisode(eps, item));
            })
            .catch(() => undefined);
        }
      }
    }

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
    if (plan.durationSeconds > 0) {
      const startPct = Math.max(0, Math.min(100, (plan.startSeconds / plan.durationSeconds) * 100));
      void scrobblePlaybackEvent("start", item, startPct);
    }
    pokePlayerOsd();
    return plan;
  } catch (err) {
    const info = extractErrorInfo(err);
    record("playback.failed", sid, {
      message: "准备播放会话失败",
      error: info.error,
      location: info.location,
      stack: info.stack,
      context: { itemId: item.Id, name: item.Name },
    });
    playerError.set(err instanceof Error ? err.message : t("player.prepareFailed"));
    return null;
  } finally {
    if (generation === playbackGeneration) playerLoading.set(false);
  }
}

export function stopPlaybackSession(): Promise<void> {
  return clearPlaybackSession(++playbackGeneration);
}

async function clearPlaybackSession(generation: number): Promise<void> {
  const prevItem = playerCurrentItem();
  const prevPos = playerPosition();
  const prevDur = playerDuration();
  if (prevItem && prevDur > 0 && !endingSession) {
    const stopPct = Math.max(0, Math.min(100, (prevPos / prevDur) * 100));
    void scrobblePlaybackEvent("stop", prevItem, stopPct);
  }
  endingSession = true;
  lastSample = null;
  playerScrubPreview.set(null);
  clearOsdHideTimer();
  clearNextEpisodeTimer();
  clearPreloadedNext();
  releaseTransportStream(activeTransportStreamId);
  activeTransportStreamId = null;
  const reporter = activeReporter;
  activeReporter = null;
  const stopped = reporter?.stop();
  if (generation !== playbackGeneration) return stopped;
  playerLoading.set(false);
  playerCurrentItem.set(null);
  playerPlan.set(null);
  playerError.set(null);
  playerBuffering.set(false);
  playerActivePopover.set(null);
  resetOsdInteractionState();
  playerSkipSegments.set([]);
  playerDismissedSkipKey.set(null);
  playerNextEpisode.set(null);
  playerNextCountdown.set(null);
  playerNextDismissed.set(false);
  trackerSyncedForSession = false;
  return stopped;
}

export type PlayerShortcutAction =
  | { type: "togglePause" }
  | { type: "seekRelative"; seconds: number }
  | { type: "volumeDelta"; delta: number }
  | { type: "toggleMute" }
  | { type: "toggleFullscreen" }
  | { type: "toggleStats" }
  | { type: "skipActiveSegment" }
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
    case "Enter":
      return { type: "skipActiveSegment" };
    case "Escape":
      return { type: "escape" };
    default:
      return null;
  }
}

const MODIFIER_ONLY_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "Super",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Unidentified",
]);

const DOM_TO_MPV_KEY: Record<string, string> = {
  " ": "SPACE",
  Spacebar: "SPACE",
  Enter: "ENTER",
  Escape: "ESC",
  Backspace: "BS",
  Tab: "TAB",
  Delete: "DEL",
  Insert: "INS",
  Home: "HOME",
  End: "END",
  PageUp: "PGUP",
  PageDown: "PGDWN",
  ArrowUp: "UP",
  ArrowDown: "DOWN",
  ArrowLeft: "LEFT",
  ArrowRight: "RIGHT",
};

/**
 * Converts a DOM/NSH KeyEvent into mpv `keypress` / `input.conf` key notation
 * (e.g. `Ctrl+1`, `Ctrl+0`, `Alt+s`, `F1`, `g`).
 */
export function formatMpvKeyName(event: {
  key: string;
  modifiers?: {
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
    platform?: boolean;
  };
}): string | null {
  const raw = event.key;
  if (!raw || MODIFIER_ONLY_KEYS.has(raw)) return null;

  const mods = event.modifiers ?? {};
  const hasCtrlOrAltOrMeta = Boolean(mods.control || mods.alt || mods.platform);

  let base: string | null = DOM_TO_MPV_KEY[raw] ?? null;
  if (!base && /^F([1-9]|1[0-2])$/.test(raw)) {
    base = raw;
  }
  if (!base && raw.length === 1) {
    base = hasCtrlOrAltOrMeta ? raw.toLowerCase() : raw;
  }
  if (!base) return null;

  const prefixes: string[] = [];
  if (mods.control) prefixes.push("Ctrl");
  if (mods.alt) prefixes.push("Alt");
  if (mods.shift && (hasCtrlOrAltOrMeta || raw.length > 1)) {
    prefixes.push("Shift");
  }
  if (mods.platform) prefixes.push("Meta");

  return prefixes.length > 0 ? `${prefixes.join("+")}+${base}` : base;
}
