import { nextSession, record } from "../../lib/diagnostics";
import {
  notifyVideoPlaybackStarting,
  notifyVideoPlaybackStopped,
} from "../music/store";
import { extractErrorInfo, logger } from "../../lib/logger";
import { StreamTransport } from "nexus-native";
import { t } from "nsh/i18n";
import { signal } from "nsh";
import {
  fetchSeriesEpisodes,
  type EmbyMediaItem,
  type EmbySessionAuth,
} from "../../lib/emby/media";
import {
  buildDirectPlayUrl,
  createPlaybackReporter,
  extractSkipSegmentsFromChapters,
  fetchPlaybackInfo,
  fetchSkipSegments,
  findActiveSkipSegment,
  findNextEpisode,
  PlaybackHttpError,
  PlaybackSourceUnavailableError,
  resolvePlaybackPlan,
  secondsToTicks,
  type PlaybackReporter,
  type PlaybackSelection,
  type ReporterStateSnapshot,
  type ResolvedChapter,
  type ResolvedPlaybackPlan,
  type SkipSegment,
} from "../../lib/emby/playback";
import { activeServer } from "../../lib/emby/store";
import {
  isSourceSessionAlive,
  resolveServerForSource,
  resolveSourceSession,
  type ResolvedSourceSession,
} from "../../lib/emby/sourceSession";
import {
  getRouteMetrics,
  normalizeServerRoutes,
  probeRoute,
  probeServerRoutes,
  recordRoutePlaybackFailure,
  recordRouteThroughputSample,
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
import { sourceItemKey, type SourceIdentity, type SourceItemRef } from "../../sources/catalog";
import { detailEpisodes, detailSource } from "../media/store";
import type {
  MpvErrorEvent,
  MpvOutputEvent,
  MpvStateEvent,
  MpvStatsEvent,
  MpvTrackItem,
  MpvTracksEvent,
} from "./MpvSurface";
import {
  beginRecoveryAttempt,
  createInitialRecoveryState,
  decideNextRecoveryAction,
  failRecoveryAttempt,
  isActiveRecoveryPhase,
  observeRecoveryFeedback,
  resetRecoveryState,
  type RecoverySnapshot,
  type RecoveryState,
} from "./recovery";
import {
  clearPreloadedNext,
  consumePreloadedNext,
  createNativeTransportHooks,
  observeNextEpisodePrefetchBuffer,
  pauseNextEpisodePrefetch,
  preloadedNextState,
  prefetchPauseActive,
  prepareNextEpisodePreload,
  PREFETCH_PAUSE_CACHE_SECONDS,
  releaseTransportStream,
  resetPrefetchPauseState,
  shouldTriggerNextPreload,
} from "./preload";
import { resetTaskRifeState } from "./rife";
import {
  playbackAutoPlayNext,
  playbackCountdownSeconds,
  playbackNoticeSeconds,
  playbackSkipIntroEnabled,
} from "./preferences";
import { recordLastPlayedItemVersion } from "../detail/versionPreferences";
import {
  applyTrackSelectionToPlan,
  buildRuntimeTrackMapping,
  buildSeriesTrackPreference,
  extractConfirmedTrackSelection,
  resetSubtitleDelayOnSwitch,
  resolveReportedTrackIndices,
  selectPreferredTracks,
  setSubtitleDelay,
  type ConfirmedTrackSelection,
  type RuntimeTrackMapping,
  type SeriesTrackPreference,
  type SubtitleDelayBindingKey,
  type TrackPreferenceLayer,
} from "./tracks";

export const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0] as const;

export interface PlaybackTask {
  taskId: number;
  loadGeneration: number;
  sourceRef: SourceItemRef;
  accountGeneration: number;
  mediaSourceId: string;
  playSessionId: string;
  session: EmbySessionAuth;
  mediaItem: EmbyMediaItem;
  upstreamStreamUrl?: string;
  lastSnapshot?: ReporterStateSnapshot;
}

export interface PlaybackStoreDeps {
  fetchPlaybackInfo: typeof fetchPlaybackInfo;
  fetchSkipSegments: typeof fetchSkipSegments;
  fetchSeriesEpisodes: typeof fetchSeriesEpisodes;
  createPlaybackReporter: typeof createPlaybackReporter;
  prepareNextEpisodePreload: typeof prepareNextEpisodePreload;
  clearPreloadedNext: typeof clearPreloadedNext;
  probeRoute: typeof probeRoute;
  probeServerRoutes: typeof probeServerRoutes;
  updateTransportUpstream: (streamId: string, url: string, headersJson: string) => boolean;
  getTransportStreamStats: (streamId: string) => { lastStatus?: number | null } | null;
  releaseTransportStream: (streamId: string | null | undefined) => void;
}

const defaultPlaybackStoreDeps: PlaybackStoreDeps = {
  fetchPlaybackInfo,
  fetchSkipSegments,
  fetchSeriesEpisodes,
  createPlaybackReporter,
  prepareNextEpisodePreload,
  clearPreloadedNext,
  probeRoute,
  probeServerRoutes,
  updateTransportUpstream: (streamId, url, headersJson) => {
    try {
      return StreamTransport.updateUpstream(streamId, url, headersJson);
    } catch {
      return false;
    }
  },
  getTransportStreamStats: (streamId) => {
    try {
      const raw = StreamTransport.streamStats(streamId);
      return raw ? (JSON.parse(raw) as { lastStatus?: number | null }) : null;
    } catch {
      return null;
    }
  },
  releaseTransportStream,
};

let playbackStoreDeps: PlaybackStoreDeps = { ...defaultPlaybackStoreDeps };

export function setPlaybackStoreDepsForTest(overrides: Partial<PlaybackStoreDeps>): void {
  playbackStoreDeps = { ...defaultPlaybackStoreDeps, ...overrides };
}

export function resetPlaybackStoreDepsForTest(): void {
  playbackStoreDeps = { ...defaultPlaybackStoreDeps };
}

export const playbackDiagnosticId = signal(0);
export const playerCurrentItem = signal<EmbyMediaItem | null>(null);
export const playerPlan = signal<ResolvedPlaybackPlan | null>(null);
export const playerActiveSource = signal<SourceIdentity | null>(null);
export const playerLoadGeneration = signal<number>(0);
export const playerSourceUnavailable = signal<{
  mediaSourceId: string;
  availableSourceIds: string[];
} | null>(null);
export const playerVideoPhase = signal<NonNullable<MpvStateEvent["videoPhase"]>>("ready");
export const playerInternalHold = () => playerVideoPhase() !== "ready";
let renderGeneration = 0;

export function beginVideoLoad(): void {
  renderGeneration = 0;
  playerVideoPhase.set("waitingForFrame");
}

export const playerLoading = signal<boolean>(false);
export const playerError = signal<string | null>(null);

export type PlayerPrepareFailureKind = "account" | "source-unavailable" | "prepare-failed";

export interface PlayerPrepareFailure {
  kind: PlayerPrepareFailureKind;
  item: EmbyMediaItem;
  selection?: PlaybackSelection;
  retryable: boolean;
}

/** Set when playback failed before an active task was established. */
export const playerPrepareFailure = signal<PlayerPrepareFailure | null>(null);
export const playerSkipSegments = signal<SkipSegment[]>([]);
export const playerDismissedSkipKey = signal<string | null>(null);
export const playerNextEpisode = signal<EmbyMediaItem | null>(null);
export const playerNextCountdown = signal<number | null>(null);
export const playerNextDismissed = signal<boolean>(false);
export const playerSeriesEpisodes = signal<EmbyMediaItem[]>([]);
export const playerSeriesEpisodesLoading = signal<boolean>(false);

export const playerScrubPreview = signal<number | null>(null);
export const playerPosition = signal<number>(0);
export const playerDuration = signal<number>(0);
export const playerPaused = signal<boolean>(false);
/** Last pause state confirmed by the native player; drives Pause/Unpause reporting. */
export const playerConfirmedPaused = signal<boolean>(false);
export const playerEof = signal<boolean>(false);
export const playerBuffering = signal<boolean>(false);
export const playerBufferPercent = signal<number>(0);
export const playerCacheDuration = signal<number>(0);
export const playerVolume = signal<number>(100);
export const playerMuted = signal<boolean>(false);
export const playerSpeed = signal<number>(1.0);

export const playerTracks = signal<MpvTrackItem[]>([]);
export const playerTrackMapping = signal<RuntimeTrackMapping | null>(null);
export const playerSubtitleDelay = signal<number>(0);
export const playerStats = signal<MpvStatsEvent | null>(null);
export const playerStatsVisible = signal<boolean>(false);

export const playerSelectedAudioId = signal<number | null>(null);
export const playerSelectedSubId = signal<string>("no");
export const seriesTrackMemory = signal<Record<string, SeriesTrackPreference>>({});

export function recordSeriesTrackPreference(
  seriesKey: string,
  preference: TrackPreferenceLayer,
): void {
  const key = seriesKey.trim();
  if (!key) return;
  const prevMap = seriesTrackMemory();
  const prevEntry = prevMap[key];
  const nextEntry: SeriesTrackPreference = {
    ...(prevEntry?.audio !== undefined ? { audio: prevEntry.audio } : {}),
    ...(prevEntry?.subtitle !== undefined ? { subtitle: prevEntry.subtitle } : {}),
    ...(preference.audio !== undefined ? { audio: preference.audio } : {}),
    ...(preference.subtitle !== undefined ? { subtitle: preference.subtitle } : {}),
    updatedAt: Date.now(),
  };
  seriesTrackMemory.set({ ...prevMap, [key]: nextEntry });
}

export function getSeriesTrackPreference(seriesKey: string): SeriesTrackPreference | null {
  const key = seriesKey.trim();
  if (!key) return null;
  return seriesTrackMemory()[key] ?? null;
}

export function clearSeriesTrackMemory(seriesKey?: string): void {
  if (seriesKey === undefined) {
    seriesTrackMemory.set({});
    return;
  }
  const key = seriesKey.trim();
  if (!key) return;
  const prevMap = seriesTrackMemory();
  if (!(key in prevMap)) return;
  const nextMap = { ...prevMap };
  delete nextMap[key];
  seriesTrackMemory.set(nextMap);
}

export type PlayerPopoverId = "tracks" | "speed" | "shaders" | "routes" | "danmaku" | "episodes";

export const playerOsdVisible = signal<boolean>(true);
export const playerPointerInOsd = signal<boolean>(false);
export const playerActivePopover = signal<PlayerPopoverId | null>(null);
export const playerRouteSwitching = signal<boolean>(false);
export const playerRecoveryState = signal<RecoveryState>(createInitialRecoveryState());
export const playerRecoveryNotice = signal<string | null>(null);

function sourceIdentityOf(ref: Pick<SourceItemRef, "sourceId" | "sourceName" | "serverKind" | "userId">): SourceIdentity {
  return {
    sourceId: ref.sourceId,
    sourceName: ref.sourceName,
    serverKind: ref.serverKind,
    userId: ref.userId,
  };
}

function activeSourceIdentity(): SourceIdentity | undefined {
  const task = activeTask;
  if (!task || endingSession) return undefined;
  if (!isSourceSessionAlive(task.sourceRef, task.accountGeneration)) return undefined;
  return sourceIdentityOf(task.sourceRef);
}

function seriesTrackKeyFor(
  identity: Pick<SourceIdentity, "sourceId" | "userId"> | null,
  item: Pick<EmbyMediaItem, "Type" | "SeriesId"> | null,
): string | null {
  if (!identity || !item || item.Type !== "Episode" || !item.SeriesId) return null;
  return `${identity.sourceId}:${identity.userId}:${item.SeriesId}`;
}

function activeSeriesTrackKey(): string | null {
  const task = activeTask;
  if (!task) return null;
  return seriesTrackKeyFor(task.sourceRef, task.mediaItem);
}

function buildReporterSnapshot(): ReporterStateSnapshot {
  const { audioStreamIndex, subtitleStreamIndex } = resolveReportedTrackIndices(
    playerTrackMapping(),
    playerSelectedAudioId(),
    playerSelectedSubId(),
  );
  return {
    positionSeconds: playerPosition(),
    paused: playerConfirmedPaused(),
    muted: playerMuted(),
    volume: playerVolume(),
    audioStreamIndex,
    subtitleStreamIndex,
  };
}

function selectInitialPlanTracks(
  plan: ResolvedPlaybackPlan,
  seriesKey: string | null,
): ResolvedPlaybackPlan {
  const preferred = selectPreferredTracks({
    audioTracks: plan.audioTracks.map((track) => ({
      embyIndex: track.embyIndex,
      label: track.label,
      language: track.language,
      codec: track.codec,
      isDefault: track.isDefault,
    })),
    subtitleTracks: plan.subtitleTracks.map((track) => ({
      embyIndex: track.embyIndex,
      label: track.label,
      language: track.language,
      codec: track.codec,
      isDefault: track.isDefault,
    })),
    seriesMemory: seriesKey ? getSeriesTrackPreference(seriesKey) : null,
  });
  const selection: ConfirmedTrackSelection = {
    audioEmbyIndex: preferred.audioEmbyIndex,
    subtitle:
      preferred.subtitleEmbyIndex === "off"
        ? { off: true }
        : {
            off: false,
            embyIndex:
              typeof preferred.subtitleEmbyIndex === "number"
                ? preferred.subtitleEmbyIndex
                : null,
          },
  };
  return applyTrackSelectionToPlan(plan, selection);
}

function setPrepareFailure(
  item: EmbyMediaItem,
  selection: PlaybackSelection | undefined,
  kind: PlayerPrepareFailureKind,
  retryable: boolean,
): void {
  playerPrepareFailure.set({
    kind,
    item,
    ...(selection ? { selection: { ...selection } } : {}),
    retryable,
  });
}

let activeTask: PlaybackTask | null = null;
let reportingStarted = false;
let activeReporter: PlaybackReporter | null = null;
let activeTransportStreamId: string | null = null;
let activeSubtitleDelayKey: SubtitleDelayBindingKey | null = null;
let osdHideTimer: ReturnType<typeof setTimeout> | null = null;
let nextEpisodeTimer: ReturnType<typeof setInterval> | null = null;
let loadedEpisodesKey: string | null = null;
let trackerSyncedForSession = false;
let endingSession = false;
let lastSample: { position: number; time: number } | null = null;
let lastThroughputSample: { cacheBytes: number; positionSeconds: number; timeMs: number } | null = null;

export function getActivePlaybackTask(): PlaybackTask | null {
  return activeTask;
}

export function notePlayerSeek(): void {
  lastSample = null;
  lastThroughputSample = null;
  if (playerRecoveryState().phase !== "idle") {
    playerRecoveryState.set(resetRecoveryState());
  }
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

export function sortSeriesEpisodes(episodes: EmbyMediaItem[]): EmbyMediaItem[] {
  return [...episodes].sort((a, b) => {
    const sa = a.ParentIndexNumber ?? 1;
    const sb = b.ParentIndexNumber ?? 1;
    if (sa !== sb) {
      if (sa === 0) return 1;
      if (sb === 0) return -1;
      return sa - sb;
    }
    return (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0);
  });
}

export async function playNextEpisodeNow(): Promise<void> {
  const next = playerNextEpisode();
  const task = activeTask;
  clearNextEpisodeTimer();
  playerNextCountdown.set(null);
  if (!next || endingSession || playerError()) return;
  const targetSource: SourceIdentity | undefined = task
    ? {
        sourceId: task.sourceRef.sourceId,
        sourceName: task.sourceRef.sourceName,
        serverKind: task.sourceRef.serverKind,
        userId: task.sourceRef.userId,
      }
    : undefined;
  await startPlaybackSession(next, { fromStart: true, targetSource });
}

export async function playEpisodeFromList(episode: EmbyMediaItem): Promise<void> {
  if (endingSession) return;
  if (episode.Id === playerCurrentItem()?.Id) {
    setActivePlayerPopover(null);
    return;
  }
  const task = activeTask;
  clearNextEpisodeTimer();
  playerNextCountdown.set(null);
  setActivePlayerPopover(null);
  const targetSource: SourceIdentity | undefined = task
    ? {
        sourceId: task.sourceRef.sourceId,
        sourceName: task.sourceRef.sourceName,
        serverKind: task.sourceRef.serverKind,
        userId: task.sourceRef.userId,
      }
    : undefined;
  const hasSavedProgress =
    (episode.UserData?.PlaybackPositionTicks ?? 0) > 0 && !episode.UserData?.Played;
  await startPlaybackSession(episode, { fromStart: !hasSavedProgress, targetSource });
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
    if (playerInternalHold() || playerPaused() || playerBuffering() || playerScrubPreview() !== null) return;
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
    if (osdFocused || playerPointerInOsd() || playerActivePopover() !== null || playerInternalHold() || playerPaused() || playerScrubPreview() !== null) {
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

export function setActivePlayerPopover(popover: PlayerPopoverId | null): void {
  playerActivePopover.set(popover);
  if (popover !== null) {
    playerOsdVisible.set(true);
    clearOsdHideTimer();
  } else {
    pokePlayerOsd();
  }
}

type PlaybackDiagStep =
  | "resolve-account"
  | "audio-focus"
  | "playback-info"
  | "resolve-plan"
  | "source-unavailable"
  | "route-switch"
  | "stop-report";

function playbackDiagContext(params: {
  sourceId?: string;
  serverKind?: string;
  step: PlaybackDiagStep;
  mediaSourceId?: string;
  loadGeneration?: number;
}): Record<string, unknown> {
  const ctx: Record<string, unknown> = {
    sourceId: params.sourceId ?? "none",
    serverKind: params.serverKind ?? "unknown",
    step: params.step,
  };
  if (params.mediaSourceId) ctx.mediaSourceId = params.mediaSourceId;
  if (typeof params.loadGeneration === "number") ctx.loadGeneration = params.loadGeneration;
  return ctx;
}

function resolveTargetPlaybackSession(
  selection?: PlaybackSelection,
): ResolvedSourceSession | null {
  if (selection?.targetSource) {
    return resolveSourceSession({
      sourceId: selection.targetSource.sourceId,
      userId: selection.targetSource.userId,
    });
  }
  const active = activeServer();
  if (!active) return null;
  return resolveSourceSession({
    sourceId: active.id,
    userId: active.userId,
  });
}

export function isCurrentPlaybackEvent(ev: {
  diagnosticId?: number;
  loadGeneration?: number;
}): boolean {
  if (ev.diagnosticId !== undefined && ev.diagnosticId !== playbackDiagnosticId()) {
    return false;
  }
  if (
    ev.loadGeneration !== undefined &&
    ev.loadGeneration > 0 &&
    ev.loadGeneration !== playerLoadGeneration()
  ) {
    return false;
  }
  return true;
}

export function isCurrentOutputEvent(ev: MpvOutputEvent): boolean {
  return !endingSession && Boolean(playerPlan()) && isCurrentPlaybackEvent(ev);
}

export function applyMpvStats(ev: MpvStatsEvent, nowMs = Date.now()): boolean {
  if (endingSession || !playerPlan() || !isCurrentPlaybackEvent(ev)) {
    return false;
  }
  playerStats.set(ev);

  // Sample sustainable route throughput only during active direct playback
  // (exclude paused state, scrubbing, route switching, proxy cache hits, and prefetch contention).
  const task = activeTask;
  const item = playerCurrentItem();
  const unreliable =
    !task ||
    playerInternalHold() ||
    playerPaused() ||
    playerScrubPreview() !== null ||
    playerRouteSwitching() ||
    activeTransportStreamId !== null ||
    preloadedNextState()?.status === "caching" ||
    !Number.isFinite(ev.cacheBytes) ||
    ev.cacheBytes < 0;

  if (unreliable) {
    lastThroughputSample = null;
    return true;
  }

  const positionSeconds = playerPosition();
  const prev = lastThroughputSample;
  if (!prev || nowMs <= prev.timeMs) {
    lastThroughputSample = { cacheBytes: ev.cacheBytes, positionSeconds, timeMs: nowMs };
    return true;
  }

  const elapsedSec = (nowMs - prev.timeMs) / 1000;
  if (elapsedSec < 0.8) {
    return true;
  }

  const deltaCacheBytes = ev.cacheBytes - prev.cacheBytes;
  const activeSource = item?.MediaSources?.find((s) => s.Id === task.mediaSourceId);
  const mediaBitrateBps =
    typeof activeSource?.Bitrate === "number" && Number.isFinite(activeSource.Bitrate) && activeSource.Bitrate > 0
      ? activeSource.Bitrate
      : 0;
  const advancedSec = Math.max(0, positionSeconds - prev.positionSeconds);
  const consumedBytes = mediaBitrateBps > 0 ? (advancedSec * mediaBitrateBps) / 8 : 0;
  const effectiveBytes = deltaCacheBytes + consumedBytes;
  lastThroughputSample = { cacheBytes: ev.cacheBytes, positionSeconds, timeMs: nowMs };

  if (effectiveBytes >= 256 * 1024) {
    const mbps = (effectiveBytes * 8) / (elapsedSec * 1_000_000);
    if (Number.isFinite(mbps) && mbps >= 0.5 && mbps <= 2000) {
      const server = resolveServerForSource(task.sourceRef);
      if (server) {
        const route = resolveActiveRoute(server);
        recordRouteThroughputSample(task.sourceRef.sourceId, route.id, mbps, nowMs);
      }
    }
  }

  return true;
}

export function formatMpvErrorMessage(event: MpvErrorEvent): string {
  const detail = event.detail?.trim() ?? "";
  switch (event.code) {
    case "glContextFailed":
      return t("player.error.glContextFailed", { detail });
    case "createPlayerFailed":
      return t("player.error.createPlayerFailed");
    case "initFailed":
      return t("player.error.initFailed", { detail });
    case "renderContextFailed":
      return t("player.error.renderContextFailed", { detail });
    case "loadFailed":
      return t("player.error.loadFailed", { detail });
    case "playbackInterrupted":
      return t("player.error.playbackInterrupted", { detail });
    case "waylandDisplayFailed":
      return t("player.error.waylandDisplayFailed");
    case "waylandProxyFailed":
      return t("player.error.waylandProxyFailed");
    case "waylandProxyBusy":
      return t("player.error.waylandProxyBusy");
    default:
      return detail || t("player.error.unknown");
  }
}

export function applyMpvState(ev: MpvStateEvent, nowMs = Date.now()): void {
  if (endingSession || !playerPlan() || playerError() || !isCurrentPlaybackEvent(ev)) return;
  if (ev.renderGeneration !== undefined) {
    if (ev.renderGeneration < renderGeneration) return;
    renderGeneration = ev.renderGeneration;
  }
  const heldForVideo = Boolean(ev.internalHold);
  const wasEof = playerEof();
  if (!heldForVideo) playerPosition.set(ev.position);
  playerVideoPhase.set(heldForVideo
    ? ev.videoPhase === "switchingShaders" ? "switchingShaders" : "waitingForFrame"
    : "ready");
  if (ev.duration > 0) {
    playerDuration.set(ev.duration);
  }
  const prevConfirmedPaused = playerConfirmedPaused();
  playerPaused.set(ev.paused);
  playerConfirmedPaused.set(ev.paused);
  if (!heldForVideo) playerEof.set(ev.eof);
  playerBuffering.set(ev.buffering);
  playerBufferPercent.set(ev.bufferPercent);
  playerCacheDuration.set(ev.cacheDuration);
  playerVolume.set(ev.volume);
  playerMuted.set(ev.muted);
  playerSpeed.set(ev.speed);
  if (heldForVideo) {
    lastSample = null;
    return;
  }
  const startReporting = !reportingStarted && !ev.buffering ? activeReporter : null;
  if (startReporting) {
    reportingStarted = true;
    const reportingTask = activeTask;
    const reporter = startReporting;
    void (async () => {
      await reporter.start();
      // Teardown already ran (and queued a final stop when the account is alive).
      if (activeReporter !== reporter) return;
      if (
        endingSession ||
        activeTask !== reportingTask ||
        !reportingTask ||
        !isSourceSessionAlive(reportingTask.sourceRef, reportingTask.accountGeneration)
      ) {
        reporter.dispose();
      }
    })();
    const item = playerCurrentItem();
    const source = reportingTask ? activeSourceIdentity() : undefined;
    if (item && source && !ev.paused && ev.duration > 0) {
      void scrobblePlaybackEvent(
        "start",
        item,
        Math.max(0, Math.min(100, ev.position / ev.duration * 100)),
        { source },
      );
    }
  }

  const recovery = playerRecoveryState();
  if (isActiveRecoveryPhase(recovery.phase)) {
    const { nextState, confirmed } = observeRecoveryFeedback(recovery, ev);
    if (nextState !== recovery) {
      playerRecoveryState.set(nextState);
    }
    if (confirmed) {
      const routeName = nextState.snapshot?.routeName;
      const notice =
        recovery.phase === "switching-backup" && routeName
          ? t("player.recoverySwitched", { name: routeName })
          : t("player.recoveryResumed");
      playerRecoveryNotice.set(notice);
    }
  }

  if (reportingStarted && !startReporting && prevConfirmedPaused !== ev.paused) {
    void activeReporter?.reportEvent(ev.paused ? "Pause" : "Unpause");
    const activeItem = playerCurrentItem();
    const source = activeSourceIdentity();
    if (activeItem && source && ev.duration > 0) {
      const pct = Math.max(0, Math.min(100, (ev.position / ev.duration) * 100));
      void scrobblePlaybackEvent(ev.paused ? "pause" : "start", activeItem, pct, { source });
    }
    if (ev.paused) {
      playerOsdVisible.set(true);
      clearOsdHideTimer();
    } else {
      pokePlayerOsd();
    }
  }

  const item = playerCurrentItem();
  const now = nowMs;
  const held = ev.paused || ev.buffering || playerScrubPreview() !== null;
  const previous = lastSample;
  lastSample = held ? null : { position: ev.position, time: now };
  const thresholdSource = activeSourceIdentity();
  if (!held && previous && item && thresholdSource && !trackerSyncedForSession && ev.duration > 0) {
    const threshold = ev.duration * trackerAutoSyncThreshold() / 100;
    const elapsed = Math.max(0, now - previous.time) / 1000;
    if (previous.position < threshold && ev.position >= threshold &&
        ev.position - previous.position <= elapsed * ev.speed + 1) {
      trackerSyncedForSession = true;
      void syncPlaybackProgressToTrackers(item, ev.position / ev.duration, {
        source: thresholdSource,
      });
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

  if (
    ev.buffering ||
    !Number.isFinite(ev.cacheDuration) ||
    ev.cacheDuration < PREFETCH_PAUSE_CACHE_SECONDS
  ) {
    pauseNextEpisodePrefetch(nowMs);
  } else {
    observeNextEpisodePrefetchBuffer({
      nowMs,
      buffering: ev.buffering,
      cacheDurationSeconds: ev.cacheDuration,
    });
  }

  const nextEp = playerNextEpisode();
  if (
    nextEp &&
    shouldTriggerNextPreload({
      hasNextEpisode: true,
      paused: ev.paused,
      hasError: Boolean(playerError()),
      buffering: ev.buffering,
      prefetchPaused: prefetchPauseActive(),
      durationSeconds: ev.duration,
      positionSeconds: ev.position,
      cacheDurationSeconds: ev.cacheDuration,
    })
  ) {
    const task = activeTask;
    if (task && isSourceSessionAlive(task.sourceRef, task.accountGeneration)) {
      void playbackStoreDeps.prepareNextEpisodePreload(task.session, nextEp, {
        ...createNativeTransportHooks(),
        sourceIdentity: sourceIdentityOf(task.sourceRef),
        accountGeneration: task.accountGeneration,
        fromStart: true,
      });
    }
  }
}

export function setPlayerSubtitleDelay(delaySeconds: number): number {
  const sanitized = Number.isFinite(delaySeconds) ? (delaySeconds === 0 ? 0 : delaySeconds) : 0;
  if (activeSubtitleDelayKey) {
    const bound = setSubtitleDelay(activeSubtitleDelayKey, sanitized);
    playerSubtitleDelay.set(bound);
    return bound;
  }
  playerSubtitleDelay.set(sanitized);
  return sanitized;
}

export function applyMpvTracks(input: MpvTrackItem[] | MpvTracksEvent): void {
  let tracks: MpvTrackItem[];
  if (Array.isArray(input)) {
    tracks = input;
  } else {
    if (endingSession || !playerPlan() || !isCurrentPlaybackEvent(input)) return;
    tracks = input.tracks;
  }
  playerTracks.set(tracks);
  const plan = playerPlan();
  const mapping = plan ? buildRuntimeTrackMapping(plan, tracks) : null;
  playerTrackMapping.set(mapping);

  const selectedAudio = tracks.find((t) => t.type === "audio" && t.selected);
  if (selectedAudio) {
    playerSelectedAudioId.set(selectedAudio.id);
  }
  const selectedSub = tracks.find((t) => t.type === "sub" && t.selected);
  const nextSubId = selectedSub ? String(selectedSub.id) : "no";
  playerSelectedSubId.set(nextSubId);

  const task = activeTask;
  if (task && mapping && nextSubId !== "no") {
    const mappedSubIndex = mapping.subtitleByMpvId.get(nextSubId);
    const nextDelayKey: SubtitleDelayBindingKey | null =
      typeof mappedSubIndex === "number"
        ? {
            sourceItemKey: sourceItemKey(task.sourceRef),
            mediaSourceId: task.mediaSourceId,
            embyIndex: mappedSubIndex,
          }
        : null;
    const delay = resetSubtitleDelayOnSwitch(activeSubtitleDelayKey, nextDelayKey, false);
    activeSubtitleDelayKey = nextDelayKey;
    playerSubtitleDelay.set(delay);
  } else {
    const delay = resetSubtitleDelayOnSwitch(activeSubtitleDelayKey, null, false);
    activeSubtitleDelayKey = null;
    playerSubtitleDelay.set(delay);
  }
}

export function selectPlayerAudioTrack(mpvId: number): void {
  playerSelectedAudioId.set(mpvId);
  const seriesKey = activeSeriesTrackKey();
  const plan = playerPlan();
  if (!seriesKey || !plan) return;
  const mapping = playerTrackMapping();
  const embyIndex = mapping?.audioByMpvId.get(mpvId) ?? null;
  if (embyIndex === null) return;
  const preference = buildSeriesTrackPreference(plan, { audioEmbyIndex: embyIndex });
  if (preference.audio) recordSeriesTrackPreference(seriesKey, preference);
}

export function selectPlayerSubtitleTrack(mpvId: string): void {
  playerSelectedSubId.set(mpvId);
  const seriesKey = activeSeriesTrackKey();
  const plan = playerPlan();
  if (!seriesKey || !plan) return;
  if (mpvId === "no") {
    recordSeriesTrackPreference(seriesKey, { subtitle: { mode: "off" } });
    return;
  }
  const mapping = playerTrackMapping();
  const embyIndex = mapping?.subtitleByMpvId.get(mpvId) ?? null;
  if (embyIndex === null) return;
  const preference = buildSeriesTrackPreference(plan, { subtitleEmbyIndex: embyIndex });
  if (preference.subtitle) recordSeriesTrackPreference(seriesKey, preference);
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
 * viewing session (activeTask.taskId, playSessionId, activeReporter & trackerSyncedForSession stay intact).
 */
export async function switchPlaybackRoute(
  targetRouteId?: string,
  options?: { reason?: "auto" | "manual"; failureDetail?: string },
): Promise<{ ok: boolean; routeName?: string; error?: string }> {
  const plan = playerPlan();
  const task = activeTask;
  if (!plan || !task || endingSession || playerRouteSwitching()) {
    return { ok: false };
  }
  if (!isSourceSessionAlive(task.sourceRef, task.accountGeneration)) {
    return { ok: false };
  }
  const baseServer = resolveServerForSource(task.sourceRef);
  if (!baseServer) {
    return { ok: false };
  }
  const routes = normalizeServerRoutes(baseServer);
  if (routes.length < 2) {
    return { ok: false };
  }

  const currentRoute = resolveActiveRoute(baseServer);
  const isAuto = options?.reason !== "manual" && !targetRouteId;
  if (!isAuto && playerRecoveryState().phase !== "idle") {
    playerRecoveryState.set(resetRecoveryState());
  }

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
        const probed = await playbackStoreDeps.probeRoute(baseServer, nextRoute);
        if (!probed.ok) {
          return {
            ok: false,
            error: probed.identityMismatch ? "identityMismatch" : (probed.metrics.lastError ?? "unreachable"),
          };
        }
      }
    } else {
      await playbackStoreDeps.probeServerRoutes(baseServer, { forceSwitch: false });
      nextRoute = selectBestRoute(baseServer, {
        excludeRouteId: currentRoute.id,
        requireVerified: true,
      });
    }

    if (
      activeTask !== task ||
      endingSession ||
      !isSourceSessionAlive(task.sourceRef, task.accountGeneration)
    ) {
      return { ok: false };
    }

    if (!nextRoute || nextRoute.id === currentRoute.id) {
      return { ok: false };
    }

    const resumeAt = Math.max(0, playerPosition());
    const wasPaused = playerPaused();
    const trackSelection = extractConfirmedTrackSelection(
      plan,
      playerTrackMapping(),
      playerSelectedAudioId(),
      playerSelectedSubId(),
    );
    playbackStoreDeps.clearPreloadedNext();
    setActiveRouteForServer(baseServer.id, nextRoute.id, { auto: isAuto });
    task.loadGeneration += 1;
    const nextSession: EmbySessionAuth = { ...task.session, url: nextRoute.url };
    playerLoadGeneration.set(task.loadGeneration);

    let nextPlan: ResolvedPlaybackPlan;
    if (activeTransportStreamId) {
      const nextSubtitles = plan.externalSubtitles.map((sub) => ({
        ...sub,
        url: rewriteUrlBase(sub.url, currentRoute.url, nextRoute.url),
      }));
      const rewrittenUpstream = task.upstreamStreamUrl
        ? rewriteUrlBase(task.upstreamStreamUrl, currentRoute.url, nextRoute.url)
        : null;
      if (rewrittenUpstream) {
        const updated = playbackStoreDeps.updateTransportUpstream(
          activeTransportStreamId,
          rewrittenUpstream,
          JSON.stringify(plan.headers),
        );
        task.upstreamStreamUrl = rewrittenUpstream;
        if (updated) {
          nextPlan = {
            ...plan,
            startSeconds: resumeAt,
            externalSubtitles: nextSubtitles,
            loadGeneration: task.loadGeneration,
            startPaused: wasPaused,
          };
        } else {
          playbackStoreDeps.releaseTransportStream(activeTransportStreamId);
          activeTransportStreamId = null;
          nextPlan = {
            ...plan,
            streamUrl: rewrittenUpstream,
            startSeconds: resumeAt,
            externalSubtitles: nextSubtitles,
            loadGeneration: task.loadGeneration,
            startPaused: wasPaused,
          };
        }
      } else {
        playbackStoreDeps.releaseTransportStream(activeTransportStreamId);
        activeTransportStreamId = null;
        const directUrl = buildDirectPlayUrl(
          nextSession,
          plan.itemId,
          plan.mediaSourceId,
          plan.playSessionId,
        );
        task.upstreamStreamUrl = directUrl;
        nextPlan = {
          ...plan,
          streamUrl: directUrl,
          startSeconds: resumeAt,
          externalSubtitles: nextSubtitles,
          loadGeneration: task.loadGeneration,
          startPaused: wasPaused,
        };
      }
    } else {
      const rewritten = rewritePlanForRoute(plan, currentRoute.url, nextRoute.url, resumeAt);
      task.upstreamStreamUrl = rewritten.streamUrl;
      nextPlan = {
        ...rewritten,
        loadGeneration: task.loadGeneration,
        startPaused: wasPaused,
      };
    }

    nextPlan = applyTrackSelectionToPlan(nextPlan, trackSelection);
    task.session = nextSession;
    playerTrackMapping.set(null);
    playerError.set(null);
    playerBuffering.set(true);
    playerPlan.set(nextPlan);
    record("playback.fallback", playbackDiagnosticId(), {
      position: Math.round(resumeAt),
      context: playbackDiagContext({
        sourceId: task.sourceRef.sourceId,
        serverKind: task.sourceRef.serverKind,
        step: "route-switch",
        mediaSourceId: task.mediaSourceId,
        loadGeneration: task.loadGeneration,
      }),
    });
    return { ok: true, routeName: nextRoute.name };
  } finally {
    playerRouteSwitching.set(false);
  }
}

export function retryCurrentPlaybackRoute(): boolean {
  const plan = playerPlan();
  const task = activeTask;
  if (!plan || !task || endingSession) {
    return false;
  }
  if (!isSourceSessionAlive(task.sourceRef, task.accountGeneration)) {
    playerError.set(t("emby.sessionExpired"));
    return false;
  }
  const trackSelection = extractConfirmedTrackSelection(
    plan,
    playerTrackMapping(),
    playerSelectedAudioId(),
    playerSelectedSubId(),
  );
  playbackStoreDeps.clearPreloadedNext();
  const resumeAt = Math.max(0, playerPosition());
  const wasPaused = playerPaused();
  task.loadGeneration += 1;
  playerLoadGeneration.set(task.loadGeneration);
  const nextPlan = applyTrackSelectionToPlan(
    {
      ...plan,
      startSeconds: resumeAt,
      loadGeneration: task.loadGeneration,
      startPaused: wasPaused,
    },
    trackSelection,
  );
  playerTrackMapping.set(null);
  playerError.set(null);
  playerBuffering.set(true);
  playerPlan.set(nextPlan);
  return true;
}

export async function refreshTemporaryPlaybackLink(): Promise<boolean> {
  const plan = playerPlan();
  const task = activeTask;
  if (!plan || !task || endingSession) {
    return false;
  }
  if (!isSourceSessionAlive(task.sourceRef, task.accountGeneration)) {
    playerError.set(t("emby.sessionExpired"));
    return false;
  }
  const trackSelection = extractConfirmedTrackSelection(
    plan,
    playerTrackMapping(),
    playerSelectedAudioId(),
    playerSelectedSubId(),
  );
  playbackStoreDeps.clearPreloadedNext();
  const resumeAt = Math.max(0, playerPosition());
  const wasPaused = playerPaused();
  const playbackInfo = await playbackStoreDeps
    .fetchPlaybackInfo(task.session, task.mediaItem.Id, {
      mediaSourceId: task.mediaSourceId,
      startTimeTicks: secondsToTicks(resumeAt),
    })
    .catch(() => null);
  if (
    activeTask !== task ||
    endingSession ||
    !isSourceSessionAlive(task.sourceRef, task.accountGeneration)
  ) {
    return false;
  }
  if (!playbackInfo) {
    return false;
  }
  let refreshed: ResolvedPlaybackPlan;
  try {
    refreshed = resolvePlaybackPlan(task.session, task.mediaItem, playbackInfo, {
      sourceId: task.mediaSourceId,
      targetSource: {
        sourceId: task.sourceRef.sourceId,
        sourceName: task.sourceRef.sourceName,
        serverKind: task.sourceRef.serverKind,
        userId: task.sourceRef.userId,
      },
    });
  } catch {
    return false;
  }
  const nextUpstreamUrl = refreshed.streamUrl;
  let finalStreamUrl = nextUpstreamUrl;
  if (activeTransportStreamId) {
    const updated = playbackStoreDeps.updateTransportUpstream(
      activeTransportStreamId,
      nextUpstreamUrl,
      JSON.stringify(refreshed.headers),
    );
    if (updated) {
      finalStreamUrl = plan.streamUrl;
    } else {
      playbackStoreDeps.releaseTransportStream(activeTransportStreamId);
      activeTransportStreamId = null;
    }
  }
  const refreshedSelected = applyTrackSelectionToPlan(refreshed, trackSelection);
  task.upstreamStreamUrl = nextUpstreamUrl;
  task.loadGeneration += 1;
  playerLoadGeneration.set(task.loadGeneration);
  const nextPlan: ResolvedPlaybackPlan = {
    ...refreshedSelected,
    playSessionId: plan.playSessionId,
    mediaSourceId: plan.mediaSourceId,
    streamUrl: finalStreamUrl,
    startSeconds: resumeAt,
    loadGeneration: task.loadGeneration,
    startPaused: wasPaused,
    ...(plan.sourceRef ? { sourceRef: plan.sourceRef } : {}),
  };
  playerTrackMapping.set(null);
  playerError.set(null);
  playerBuffering.set(true);
  playerPlan.set(nextPlan);
  return true;
}

function isTemporaryLinkExpiredError(ev: MpvErrorEvent): boolean {
  const detail = ev.detail ?? "";
  if (/\b(403|410)\b/.test(detail)) {
    return true;
  }
  if (activeTransportStreamId) {
    const stats = playbackStoreDeps.getTransportStreamStats(activeTransportStreamId);
    if (stats?.lastStatus === 403 || stats?.lastStatus === 410) {
      return true;
    }
  }
  return false;
}

function buildRecoverySnapshot(
  task: PlaybackTask,
  targetLoadGeneration: number,
  prev: RecoveryState,
  routeName?: string,
): RecoverySnapshot {
  const carry = isActiveRecoveryPhase(prev.phase) ? prev.snapshot : null;
  return {
    diagnosticId: playbackDiagnosticId(),
    targetLoadGeneration,
    positionSeconds: Math.max(0, playerPosition()),
    paused: playerPaused(),
    audioId: playerSelectedAudioId(),
    subId: playerSelectedSubId(),
    routeName,
    triedCurrentRetry: Boolean(carry?.triedCurrentRetry),
    triedBackupRoute: Boolean(carry?.triedBackupRoute),
    triedLinkRefresh: Boolean(carry?.triedLinkRefresh),
  };
}

export async function handlePlaybackInterruption(ev: MpvErrorEvent): Promise<void> {
  if (endingSession || !playerPlan() || playerRouteSwitching() || !isCurrentPlaybackEvent(ev)) {
    return;
  }
  playbackStoreDeps.clearPreloadedNext();

  if (ev.code !== "loadFailed" && ev.code !== "playbackInterrupted") {
    playerRecoveryState.set(failRecoveryAttempt(playerRecoveryState()));
    playerError.set(formatMpvErrorMessage(ev));
    return;
  }

  const task = activeTask;
  if (!task) {
    playerRecoveryState.set(failRecoveryAttempt(playerRecoveryState()));
    playerError.set(formatMpvErrorMessage(ev));
    return;
  }

  const baseServer = resolveServerForSource(task.sourceRef);
  const routes = baseServer ? normalizeServerRoutes(baseServer) : [];
  const hasBackupRoute = routes.length > 1;
  const linkExpired = isTemporaryLinkExpiredError(ev);

  while (activeTask === task && !endingSession) {
    const accountAlive = isSourceSessionAlive(task.sourceRef, task.accountGeneration);
    const currentRecovery = playerRecoveryState();
    const decision = decideNextRecoveryAction(currentRecovery, {
      hasBackupRoute,
      isTemporaryLinkExpired: linkExpired,
      accountAlive,
    });

    if (decision.action === "abort") {
      playerRecoveryState.set(failRecoveryAttempt(currentRecovery));
      playerError.set(t("emby.sessionExpired"));
      return;
    }

    if (decision.action === "refresh-link") {
      const nextState = beginRecoveryAttempt(
        currentRecovery,
        "refreshing-link",
        buildRecoverySnapshot(task, task.loadGeneration + 1, currentRecovery),
      );
      playerRecoveryState.set(nextState);
      const refreshed = await refreshTemporaryPlaybackLink();
      if (refreshed) return;
      if (activeTask !== task || endingSession || playerRecoveryState().phase !== "refreshing-link") {
        return;
      }
      continue;
    }

    if (decision.action === "retry-current") {
      const nextState = beginRecoveryAttempt(
        currentRecovery,
        "retrying-current",
        buildRecoverySnapshot(task, task.loadGeneration + 1, currentRecovery),
      );
      playerRecoveryState.set(nextState);
      const retried = retryCurrentPlaybackRoute();
      if (retried) return;
      continue;
    }

    if (decision.action === "switch-backup") {
      const nextState = beginRecoveryAttempt(
        currentRecovery,
        "switching-backup",
        buildRecoverySnapshot(task, task.loadGeneration + 1, currentRecovery),
      );
      playerRecoveryState.set(nextState);
      const switched = await switchPlaybackRoute(undefined, {
        reason: "auto",
        failureDetail: ev.code,
      });
      if (activeTask !== task || endingSession || playerRecoveryState().phase !== "switching-backup") {
        return;
      }
      if (switched.ok) {
        const snap = playerRecoveryState().snapshot;
        if (snap) {
          playerRecoveryState.set(
            beginRecoveryAttempt(playerRecoveryState(), "switching-backup", {
              ...snap,
              targetLoadGeneration: task.loadGeneration,
              routeName: switched.routeName,
            }),
          );
        }
        return;
      }
      continue;
    }

    playerRecoveryState.set(failRecoveryAttempt(currentRecovery));
    playerError.set(formatMpvErrorMessage(ev));
    return;
  }
}

export function reportDiscretePlayerEvent(eventName: string): void {
  if (reportingStarted && !playerInternalHold()) void activeReporter?.reportEvent(eventName);
}

let playbackGeneration = 0;

export async function startPlaybackSession(
  item: EmbyMediaItem,
  selection?: PlaybackSelection,
): Promise<ResolvedPlaybackPlan | null> {
  const prepareSelection: PlaybackSelection | undefined = selection
    ? { ...selection, ...(selection.targetSource ? { targetSource: { ...selection.targetSource } } : {}) }
    : undefined;
  const resolved = resolveTargetPlaybackSession(selection);
  const preloaded = resolved
    ? consumePreloadedNext({
        sourceId: resolved.identity.sourceId,
        userId: resolved.identity.userId,
        itemId: item.Id,
        mediaSourceId: selection?.sourceId,
        fromStart: Boolean(selection?.fromStart),
        accountGeneration: resolved.accountGeneration,
        isAlive: () => isSourceSessionAlive(resolved.identity, resolved.accountGeneration),
        releaseOnMismatch: true,
      })
    : null;
  let preloadedHandedOff = false;
  let preloadedReleased = false;
  const releaseOwnedPreloaded = () => {
    if (!preloaded || preloadedHandedOff || preloadedReleased) return;
    preloadedReleased = true;
    const streamId = preloaded.transportStreamId;
    if (streamId) {
      playbackStoreDeps.releaseTransportStream(streamId);
      if (activeTransportStreamId === streamId) activeTransportStreamId = null;
    }
  };
  playerPrepareFailure.set(null);
  if (!preloaded) {
    playbackStoreDeps.clearPreloadedNext();
  }

  try {
    const activeForDiag = activeServer();
    const diagSourceId = resolved?.identity.sourceId ?? selection?.targetSource?.sourceId ?? activeForDiag?.id;
    const diagServerKind = resolved?.identity.serverKind ?? selection?.targetSource?.serverKind ?? activeForDiag?.kind;

    const nextSeriesKey =
      resolved && item.Type === "Episode" && item.SeriesId
        ? `${resolved.identity.sourceId}:${resolved.identity.userId}:${item.SeriesId}`
        : null;
    const sid = nextSession();
    const begin = Date.now();
    const generation = ++playbackGeneration;
    await clearPlaybackSession(generation, nextSeriesKey);
    if (generation !== playbackGeneration) return null;
    resetTaskRifeState();
    playbackDiagnosticId.set(sid);
    record("playback.prepare", sid, {
      context: playbackDiagContext({
        sourceId: diagSourceId,
        serverKind: diagServerKind,
        step: "resolve-account",
        mediaSourceId: selection?.sourceId,
      }),
    });
    playerSourceUnavailable.set(null);

    if (!resolved) {
      record("playback.failed", sid, {
        context: playbackDiagContext({
          sourceId: diagSourceId,
          serverKind: diagServerKind,
          step: "resolve-account",
          mediaSourceId: selection?.sourceId,
        }),
      });
      const target = selection?.targetSource;
      const sourceExists = target ? Boolean(resolveServerForSource(target)) : Boolean(activeServer());
      playerError.set(sourceExists ? t("emby.sessionExpired") : t("player.startingError"));
      setPrepareFailure(item, prepareSelection, "account", false);
      return null;
    }

    const audioFocus = await notifyVideoPlaybackStarting();
    if (audioFocus.pauseFailed) {
      logger.warn("playback", "视频抢占时音频暂停未确认，音乐可能仍在播放", {
        code: "playback.music_pause_failed",
        context: playbackDiagContext({
          sourceId: diagSourceId,
          serverKind: diagServerKind,
          step: "audio-focus",
          mediaSourceId: selection?.sourceId,
        }),
      });
    }
    if (generation !== playbackGeneration) return null;

    const { session, identity, accountGeneration } = resolved;
    const sourceRef: SourceItemRef = { ...identity, itemId: item.Id };
    if (!isSourceSessionAlive(identity, accountGeneration)) {
      record("playback.failed", sid, {
        message: "目标账号会话已失效",
        context: playbackDiagContext({
          sourceId: identity.sourceId,
          serverKind: identity.serverKind,
          step: "resolve-account",
          mediaSourceId: selection?.sourceId,
          loadGeneration: 1,
        }),
      });
      playerActiveSource.set(null);
      playerLoadGeneration.set(0);
      playerError.set(t("emby.sessionExpired"));
      setPrepareFailure(item, prepareSelection, "account", false);
      notifyVideoPlaybackStopped();
      return null;
    }

    playerLoading.set(true);
    playerCurrentItem.set(item);
    playerActiveSource.set(identity);
    playerLoadGeneration.set(1);
    playerError.set(null);
    playerStats.set(null);
    playerStatsVisible.set(false);
    playerTracks.set([]);
    playerTrackMapping.set(null);
    playerSubtitleDelay.set(resetSubtitleDelayOnSwitch(activeSubtitleDelayKey, null, false));
    activeSubtitleDelayKey = null;
    playerActivePopover.set(null);
    playerOsdVisible.set(true);
    playerSkipSegments.set([]);
    playerDismissedSkipKey.set(null);
    playerNextEpisode.set(null);
    playerNextCountdown.set(null);
    playerNextDismissed.set(false);
    if (nextSeriesKey !== loadedEpisodesKey) {
      loadedEpisodesKey = null;
      playerSeriesEpisodes.set([]);
      playerSeriesEpisodesLoading.set(false);
    }
    trackerSyncedForSession = false;
    resetPrefetchPauseState();

    try {
      let plan: ResolvedPlaybackPlan;
      let upstreamStreamUrl: string | undefined;
      if (preloaded) {
        plan = preloaded.plan;
        activeTransportStreamId = preloaded.transportStreamId ?? null;
        upstreamStreamUrl =
          preloaded.upstreamUrl ?? (activeTransportStreamId ? undefined : plan.streamUrl);
        record("playback.info", sid, {
          ms: 0,
          context: playbackDiagContext({
            sourceId: identity.sourceId,
            serverKind: identity.serverKind,
            step: "playback-info",
            mediaSourceId: plan.mediaSourceId,
            loadGeneration: 1,
          }),
        });
      } else {
        const startTicks = selection?.fromStart
          ? 0
          : (item.UserData?.PlaybackPositionTicks ?? 0);
        let http: number | undefined;
        const playbackInfo = await playbackStoreDeps
          .fetchPlaybackInfo(session, item.Id, {
            mediaSourceId: selection?.sourceId,
            startTimeTicks: startTicks,
          })
          .catch((error) => {
            if (error instanceof PlaybackHttpError) http = error.status;
            return null;
          });
        if (generation !== playbackGeneration) return null;
        if (!isSourceSessionAlive(identity, accountGeneration)) {
          record("playback.failed", sid, {
            message: "目标账号会话已失效",
            context: playbackDiagContext({
              sourceId: identity.sourceId,
              serverKind: identity.serverKind,
              step: "resolve-account",
              mediaSourceId: selection?.sourceId,
              loadGeneration: 1,
            }),
          });
          playerActiveSource.set(null);
          playerLoadGeneration.set(0);
          playerError.set(t("emby.sessionExpired"));
          setPrepareFailure(item, prepareSelection, "account", false);
          notifyVideoPlaybackStopped();
          return null;
        }
        record(playbackInfo ? "playback.info" : "playback.fallback", sid, {
          http,
          ms: Math.max(0, Date.now() - begin),
          context: playbackDiagContext({
            sourceId: identity.sourceId,
            serverKind: identity.serverKind,
            step: "playback-info",
            mediaSourceId: selection?.sourceId,
            loadGeneration: 1,
          }),
        });
        plan = resolvePlaybackPlan(session, item, playbackInfo, {
          ...selection,
          targetSource: identity,
        });
        upstreamStreamUrl = plan.streamUrl;
      }

      plan = {
        ...plan,
        sourceRef,
        loadGeneration: 1,
        startPaused: false,
      };
      plan = selectInitialPlanTracks(plan, nextSeriesKey);

      const task: PlaybackTask = {
        taskId: generation,
        loadGeneration: 1,
        sourceRef,
        accountGeneration,
        mediaSourceId: plan.mediaSourceId,
        playSessionId: plan.playSessionId,
        session,
        mediaItem: item,
        upstreamStreamUrl,
      };
      activeTask = task;

      endingSession = false;
      playerPlan.set(plan);
      recordLastPlayedItemVersion({
        sourceId: task.sourceRef.sourceId,
        userId: task.sourceRef.userId,
        itemId: task.sourceRef.itemId,
        mediaSourceId: plan.mediaSourceId,
        audioIndex: plan.initialAudioEmbyIndex ?? undefined,
        subtitleIndex:
          plan.initialSubtitleMpvId === "no"
            ? "off"
            : (plan.initialSubtitleEmbyIndex ?? undefined),
      });
      playerSkipSegments.set(
        preloaded && preloaded.skipSegments.length > 0
          ? preloaded.skipSegments
          : extractSkipSegmentsFromChapters(plan.chapters, plan.durationSeconds),
      );
      playerPosition.set(plan.startSeconds);
      playerDuration.set(plan.durationSeconds);
      playerPaused.set(Boolean(plan.startPaused));
      playerConfirmedPaused.set(Boolean(plan.startPaused));
      playerEof.set(false);
      playerBuffering.set(true);
      playerSelectedAudioId.set(plan.initialAudioMpvId);
      playerSelectedSubId.set(plan.initialSubtitleMpvId);

      // Best-effort MediaSegments / Intro Skipper segments (merges with chapter heuristics)
      if (item.Type === "Episode") {
        if (!preloaded || preloaded.skipSegments.length === 0) {
          void playbackStoreDeps.fetchSkipSegments(task.session, item.Id).then((remoteSegs) => {
            if (
              generation !== playbackGeneration ||
              activeTask !== task ||
              !isSourceSessionAlive(task.sourceRef, task.accountGeneration) ||
              remoteSegs.length === 0
            ) {
              return;
            }
            playerSkipSegments.set(remoteSegs);
          });
        }

        // Resolve series episodes for episode sidebar and auto-play countdown
        if (item.SeriesId) {
          const seriesKey = `${task.sourceRef.sourceId}:${task.sourceRef.userId}:${item.SeriesId}`;
          const existingEps = playerSeriesEpisodes();
          const cachedEps = detailEpisodes();
          const cachedSrc = detailSource();
          const sameDetailSource =
            cachedSrc?.sourceId === task.sourceRef.sourceId &&
            cachedSrc?.userId === task.sourceRef.userId;

          if (loadedEpisodesKey === seriesKey && existingEps.length > 0) {
            playerSeriesEpisodesLoading.set(false);
            playerNextEpisode.set(findNextEpisode(existingEps, item));
          } else if (
            sameDetailSource &&
            cachedEps.length > 0 &&
            cachedEps[0]?.SeriesId === item.SeriesId
          ) {
            const sorted = sortSeriesEpisodes(cachedEps);
            loadedEpisodesKey = seriesKey;
            playerSeriesEpisodes.set(sorted);
            playerSeriesEpisodesLoading.set(false);
            playerNextEpisode.set(findNextEpisode(sorted, item));
          } else {
            loadedEpisodesKey = null;
            playerSeriesEpisodes.set([]);
            playerSeriesEpisodesLoading.set(true);
            void playbackStoreDeps
              .fetchSeriesEpisodes(task.session, item.SeriesId)
              .then((eps) => {
                if (
                  generation !== playbackGeneration ||
                  activeTask !== task ||
                  !isSourceSessionAlive(task.sourceRef, task.accountGeneration)
                ) {
                  return;
                }
                const sorted = sortSeriesEpisodes(eps);
                loadedEpisodesKey = seriesKey;
                playerSeriesEpisodes.set(sorted);
                playerSeriesEpisodesLoading.set(false);
                playerNextEpisode.set(findNextEpisode(sorted, item));
              })
              .catch(() => {
                if (generation === playbackGeneration && activeTask === task) {
                  playerSeriesEpisodesLoading.set(false);
                }
              });
          }
        } else {
          loadedEpisodesKey = null;
          playerSeriesEpisodes.set([]);
          playerSeriesEpisodesLoading.set(false);
        }
      } else {
        loadedEpisodesKey = null;
        playerSeriesEpisodes.set([]);
        playerSeriesEpisodesLoading.set(false);
      }

      task.lastSnapshot = buildReporterSnapshot();
      const taskSnapshot = (): ReporterStateSnapshot => {
        if (activeTask !== task || endingSession || generation !== playbackGeneration) {
          return task.lastSnapshot ?? buildReporterSnapshot();
        }
        const snap = buildReporterSnapshot();
        task.lastSnapshot = snap;
        return snap;
      };
      const reporter = playbackStoreDeps.createPlaybackReporter(
        task.session,
        plan,
        taskSnapshot,
        {
          intervalMs: 10_000,
          observe: (code, fields) => record(code, sid, fields),
          getSession: () => task.session,
        },
      );

      activeReporter = reporter;
      pokePlayerOsd();
      preloadedHandedOff = true;
      return plan;
    } catch (err) {
      if (generation === playbackGeneration) notifyVideoPlaybackStopped();
      if (err instanceof PlaybackSourceUnavailableError) {
        playerSourceUnavailable.set({
          mediaSourceId: err.mediaSourceId,
          availableSourceIds: err.availableSourceIds,
        });
        playerError.set(err.message);
        setPrepareFailure(
          item,
          prepareSelection,
          "source-unavailable",
          err.availableSourceIds.length > 0,
        );
        record("playback.failed", sid, {
          message: "请求的媒体源不可用",
          error: err.message,
          context: playbackDiagContext({
            sourceId: identity.sourceId,
            serverKind: identity.serverKind,
            step: "source-unavailable",
            mediaSourceId: err.mediaSourceId,
            loadGeneration: 1,
          }),
        });
        return null;
      }
      const info = extractErrorInfo(err);
      record("playback.failed", sid, {
        message: "准备播放会话失败",
        error: info.error,
        location: info.location,
        stack: info.stack,
        context: playbackDiagContext({
          sourceId: identity.sourceId,
          serverKind: identity.serverKind,
          step: "resolve-plan",
          mediaSourceId: selection?.sourceId,
          loadGeneration: 1,
        }),
      });
      playerError.set(err instanceof Error ? err.message : t("player.prepareFailed"));
      setPrepareFailure(item, prepareSelection, "prepare-failed", true);
      return null;
    } finally {
      if (generation === playbackGeneration) playerLoading.set(false);
    }
  } finally {
    releaseOwnedPreloaded();
  }
}

export async function retryPreparedPlayback(): Promise<boolean> {
  const failure = playerPrepareFailure();
  if (!failure || !failure.retryable) return false;
  let selection = failure.selection ? { ...failure.selection } : undefined;
  if (failure.kind === "source-unavailable") {
    const unavailable = playerSourceUnavailable();
    const available = unavailable?.availableSourceIds ?? [];
    if (available.length > 0) {
      selection = { ...selection, sourceId: available[0] };
    } else {
      return false;
    }
  }
  const plan = await startPlaybackSession(failure.item, selection);
  return plan !== null;
}

export function stopPlaybackSession(): Promise<void> {
  return clearPlaybackSession(++playbackGeneration);
}

async function clearPlaybackSession(
  generation: number,
  preserveSeriesKey: string | null = null,
): Promise<void> {
  const task = activeTask;
  const prevItem = playerCurrentItem();
  const prevPos = playerPosition();
  const prevDur = playerDuration();
  const prevSid = playbackDiagnosticId();
  const taskAlive = Boolean(
    task && isSourceSessionAlive(task.sourceRef, task.accountGeneration),
  );
  if (task && !endingSession) {
    task.lastSnapshot = buildReporterSnapshot();
  }
  const finalSnapshot = task?.lastSnapshot;
  if (reportingStarted && task && taskAlive && prevItem && prevDur > 0 && !endingSession) {
    const stopPct = Math.max(0, Math.min(100, (prevPos / prevDur) * 100));
    void scrobblePlaybackEvent("stop", prevItem, stopPct, {
      source: sourceIdentityOf(task.sourceRef),
    });
  }
  endingSession = true;
  lastSample = null;
  lastThroughputSample = null;
  playerScrubPreview.set(null);
  clearOsdHideTimer();
  clearNextEpisodeTimer();
  playbackStoreDeps.clearPreloadedNext();
  resetPrefetchPauseState();
  resetTaskRifeState();
  playerRecoveryState.set(resetRecoveryState());
  playerRecoveryNotice.set(null);
  playbackStoreDeps.releaseTransportStream(activeTransportStreamId);
  activeTransportStreamId = null;
  activeTask = null;
  const reporter = activeReporter;
  activeReporter = null;
  reportingStarted = false;
  let stopped: Promise<void> | undefined;
  if (reporter) {
    if (task && taskAlive) {
      stopped = reporter.stop(finalSnapshot);
    } else {
      reporter.dispose();
      if (task) {
        record("progress.stop_failed", prevSid, {
          message: "源账号已登出或失效，跳过播放停止回写",
          context: playbackDiagContext({
            sourceId: task.sourceRef.sourceId,
            serverKind: task.sourceRef.serverKind,
            step: "stop-report",
            mediaSourceId: task.mediaSourceId,
            loadGeneration: task.loadGeneration,
          }),
        });
      }
    }
  }
  if (generation !== playbackGeneration) return stopped;
  playerLoading.set(false);
  playerCurrentItem.set(null);
  playerPlan.set(null);
  renderGeneration = 0;
  playerVideoPhase.set("ready");
  playerActiveSource.set(null);
  playerLoadGeneration.set(0);
  playerSourceUnavailable.set(null);
  playerError.set(null);
  playerPrepareFailure.set(null);
  playerPaused.set(false);
  playerConfirmedPaused.set(false);
  playerTracks.set([]);
  playerTrackMapping.set(null);
  playerSubtitleDelay.set(resetSubtitleDelayOnSwitch(activeSubtitleDelayKey, null, false));
  activeSubtitleDelayKey = null;
  playerBuffering.set(false);
  playerActivePopover.set(null);
  resetOsdInteractionState();
  playerSkipSegments.set([]);
  playerDismissedSkipKey.set(null);
  playerNextEpisode.set(null);
  playerNextCountdown.set(null);
  playerNextDismissed.set(false);
  if (!preserveSeriesKey || preserveSeriesKey !== loadedEpisodesKey) {
    loadedEpisodesKey = null;
    playerSeriesEpisodes.set([]);
    playerSeriesEpisodesLoading.set(false);
  }
  trackerSyncedForSession = false;
  notifyVideoPlaybackStopped();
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
