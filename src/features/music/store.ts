import { computed, signal } from "nsh";
import {
  activeServer,
  activeServerId as activeServerIdSignal,
  savedServers,
} from "../../lib/config";
import { resolveSourceSession } from "../../lib/emby/sourceSession";
import {
  addTracksToPlaylist,
  buildTrackStreamUrl,
  createMusicPlaylist,
  extractAudioQuality,
  fetchAlbumTracks,
  fetchArtistTopTracks,
  fetchMusicAlbums,
  fetchMusicArtists,
  fetchMusicPlaylists,
  fetchMusicTracks,
  fetchMusicViews,
  fetchPlaylistTracks,
  fetchTrackLyrics,
  isMusicLibraryView,
  PlaylistPermissionError,
  removeTracksFromPlaylist,
  reportMusicPlaybackProgress,
  reportMusicPlaybackStart,
  reportMusicPlaybackStopped,
  sortAlbumTracks,
  type MusicAlbum,
  type MusicArtist,
  type MusicLyricsResult,
  type MusicPlaybackReportPayload,
  type MusicPlaylist,
  type MusicTrack,
} from "../../lib/mediabrowser/music";
import { secondsToTicks, TICKS_PER_SECOND } from "../../lib/mediabrowser/playback";
import type { MediaSessionAuth } from "../../lib/mediabrowser/media";
import {
  resolveServerKind,
  type EmbyServerConfig,
  type MediaServerKind,
} from "../../lib/emby/types";
import type { MediaLibraryView } from "../../lib/mediabrowser/types";
import { buildImageUrl, setItemFavorite } from "../../lib/emby/media";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import { createDefaultAudioEngine } from "./audioEngine";
import { MediaFocusCoordinator } from "./focusCoordinator";
import { MusicQueueEngine, type MusicQueueNextResult } from "./queue";
import type {
  AudioEngine,
  AudioEngineState,
  MediaFocusOwner,
  MusicQueueItem,
  RepeatMode,
} from "./types";

export type MusicSubTab = "albums" | "artists" | "tracks" | "playlists" | "favorites";
export type MusicSortBy = string;

export interface MusicServerEntry {
  id: string;
  name: string;
  kind: MediaServerKind;
  userId: string;
  server: EmbyServerConfig;
  views: MediaLibraryView[];
}

export type ActiveMusicDetail =
  | { kind: "album"; album: MusicAlbum; tracks: MusicTrack[] }
  | { kind: "artist"; artist: MusicArtist; albums: MusicAlbum[]; topTracks: MusicTrack[] }
  | { kind: "playlist"; playlist: MusicPlaylist; tracks: MusicTrack[] };

export interface MusicPlaylistMutationResult {
  ok: boolean;
  readOnly: boolean;
  playlist?: MusicPlaylist;
  error?: string;
}

export type PlayableMusicTrack = MusicTrack | MusicQueueItem;

export interface MusicStoreDeps {
  listServers: () => EmbyServerConfig[];
  activeServerId: () => string | null;
  resolveSession: (ref: { sourceId: string; userId?: string }) => { session: MediaSessionAuth } | null;
  fetchMusicViews: typeof fetchMusicViews;
  fetchMusicAlbums: typeof fetchMusicAlbums;
  fetchAlbumTracks: typeof fetchAlbumTracks;
  fetchMusicArtists: typeof fetchMusicArtists;
  fetchArtistTopTracks: typeof fetchArtistTopTracks;
  fetchMusicTracks: typeof fetchMusicTracks;
  fetchMusicPlaylists: typeof fetchMusicPlaylists;
  fetchPlaylistTracks: typeof fetchPlaylistTracks;
  createMusicPlaylist: typeof createMusicPlaylist;
  addTracksToPlaylist: typeof addTracksToPlaylist;
  removeTracksFromPlaylist: typeof removeTracksFromPlaylist;
  fetchTrackLyrics: typeof fetchTrackLyrics;
  reportMusicPlaybackStart: typeof reportMusicPlaybackStart;
  reportMusicPlaybackProgress: typeof reportMusicPlaybackProgress;
  reportMusicPlaybackStopped: typeof reportMusicPlaybackStopped;
  setItemFavorite: typeof setItemFavorite;
  pollIntervalMs: number;
}

const defaultMusicStoreDeps: MusicStoreDeps = {
  listServers: () => savedServers(),
  activeServerId: () => activeServerIdSignal() ?? activeServer()?.id ?? null,
  resolveSession: (ref) => resolveSourceSession(ref),
  fetchMusicViews,
  fetchMusicAlbums,
  fetchAlbumTracks,
  fetchMusicArtists,
  fetchArtistTopTracks,
  fetchMusicTracks,
  fetchMusicPlaylists,
  fetchPlaylistTracks,
  createMusicPlaylist,
  addTracksToPlaylist,
  removeTracksFromPlaylist,
  fetchTrackLyrics,
  reportMusicPlaybackStart,
  reportMusicPlaybackProgress,
  reportMusicPlaybackStopped,
  setItemFavorite,
  pollIntervalMs: 120,
};

let musicStoreDeps: MusicStoreDeps = { ...defaultMusicStoreDeps };
let testEngine: AudioEngine | null = null;
let defaultEngine: AudioEngine | null = null;

function getAudioEngine(): AudioEngine {
  if (testEngine) return testEngine;
  if (!defaultEngine) defaultEngine = createDefaultAudioEngine();
  return defaultEngine;
}

// ---------------------------------------------------------------------------
// Discovery signals
// ---------------------------------------------------------------------------

export const musicServers = signal<MusicServerEntry[]>([]);
export const selectedMusicServerId = signal<string>("");
export const selectedMusicViewId = signal<string>("");
export const hasAnyMusicLibrary = computed(() => musicServers().length > 0);

export const selectedMusicServer = computed<MusicServerEntry | null>(
  () =>
    musicServers().find((entry) => entry.id === selectedMusicServerId()) ??
    musicServers()[0] ??
    null,
);
export const musicViews = computed<MediaLibraryView[]>(
  () => selectedMusicServer()?.views ?? [],
);

// ---------------------------------------------------------------------------
// Browse signals
// ---------------------------------------------------------------------------

export const musicSubTab = signal<MusicSubTab>("albums");
export const musicSortBy = signal<MusicSortBy>("SortName");
export const musicFilterQuery = signal<string>("");
export const albums = signal<MusicAlbum[]>([]);
export const artists = signal<MusicArtist[]>([]);
export const tracks = signal<MusicTrack[]>([]);
export const playlists = signal<MusicPlaylist[]>([]);
export const favoriteTracks = signal<MusicTrack[]>([]);
export const musicLoading = signal<boolean>(false);
export const musicError = signal<string | null>(null);
export const playlistReadOnlyByServer = signal<Record<string, boolean>>({});

// ---------------------------------------------------------------------------
// Detail signal
// ---------------------------------------------------------------------------

export const activeMusicDetail = signal<ActiveMusicDetail | null>(null);

// ---------------------------------------------------------------------------
// Playback & queue signals
// ---------------------------------------------------------------------------

export const currentTrack = signal<MusicQueueItem | null>(null);
export const queueEntries = signal<MusicQueueItem[]>([]);
export const playbackStatus = signal<AudioEngineState["status"]>("idle");
export const positionSeconds = signal<number>(0);
export const durationSeconds = signal<number>(0);
export const volume = signal<number>(100);
export const shuffleEnabled = signal<boolean>(false);
export const repeatMode = signal<RepeatMode>("off");
export const audioQualityLabel = signal<string>("");
export const playbackError = signal<string | null>(null);
export const nowPlayingOpen = signal<boolean>(false);
export const currentLyrics = signal<MusicLyricsResult>(emptyLyrics());
export const lyricsLoading = signal<boolean>(false);
export const musicFocusOwner = signal<MediaFocusOwner>("none");

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

const PROGRESS_REPORT_INTERVAL_MS = 10_000;

let queue = new MusicQueueEngine();
let queueItemCounter = 0;
let loadGenerationCounter = 0;
let currentGenerationId = 0;
let lastEofHandledGeneration: number | null = null;
let lyricsGenerationCounter = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let lastProgressReportAt = 0;
let discoveryRequestSeq = 0;
let browseRequestSeq = 0;
let detailRequestSeq = 0;
let browseLoadingFlag = false;
let detailLoadingFlag = false;
let playlistsLoadedForSource: string | null = null;
let playlistsRequestSeq = 0;
let userPausedDuringLoad = false;
let videoPauseHandler: (() => Promise<void> | void) | null = null;
const trackByKey = new Map<string, MusicTrack>();

interface PlaybackReportContext {
  session: MediaSessionAuth;
  entry: MusicQueueItem;
  track: MusicTrack;
  playSessionId: string;
}

let activePlaybackContext: PlaybackReportContext | null = null;

function emptyLyrics(): MusicLyricsResult {
  return { synced: false, lines: [], source: "none" };
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Music request failed";
}

function setLoadingFlag(scope: "browse" | "detail", value: boolean): void {
  if (scope === "browse") browseLoadingFlag = value;
  else detailLoadingFlag = value;
  musicLoading.set(browseLoadingFlag || detailLoadingFlag);
}

function resetPlaylistCache(): void {
  playlistsLoadedForSource = null;
  ++playlistsRequestSeq;
  playlists.set([]);
}

function syncQueueSignals(): void {
  queueEntries.set(queue.getEntries());
  shuffleEnabled.set(queue.isShuffleEnabled());
  repeatMode.set(queue.getRepeatMode());
}

function nextQueueEntryId(sourceId: string, itemId: string): string {
  queueItemCounter += 1;
  return `${sourceId}:${itemId}:q${queueItemCounter}`;
}

function trackCacheKey(sourceId: string, itemId: string): string {
  return `${sourceId}:${itemId}`;
}

function rememberTracks(sourceId: string, list: MusicTrack[]): void {
  if (!sourceId) return;
  for (const track of list) {
    if (track && typeof track.Id === "string" && track.Id) {
      trackByKey.set(trackCacheKey(sourceId, track.Id), track);
    }
  }
}

function artistsFromTrack(track: MusicTrack): string[] {
  if (Array.isArray(track.Artists) && track.Artists.length > 0) {
    return track.Artists.filter((name) => typeof name === "string" && name.trim().length > 0);
  }
  if (Array.isArray(track.ArtistItems) && track.ArtistItems.length > 0) {
    return track.ArtistItems
      .map((artist) => artist?.Name)
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  }
  if (Array.isArray(track.AlbumArtists) && track.AlbumArtists.length > 0) {
    return track.AlbumArtists
      .map((artist) => artist?.Name)
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
  }
  if (typeof track.AlbumArtist === "string" && track.AlbumArtist.trim()) {
    return [track.AlbumArtist];
  }
  return [];
}

function toQueueItem(track: MusicTrack, sourceId: string): MusicQueueItem {
  const key = trackCacheKey(sourceId, track.Id);
  if (track.Id) trackByKey.set(key, track);
  const quality = extractAudioQuality(track);
  const ticks =
    typeof track.RunTimeTicks === "number" && Number.isFinite(track.RunTimeTicks) && track.RunTimeTicks > 0
      ? track.RunTimeTicks
      : 0;
  const duration = ticks / TICKS_PER_SECOND;
  return {
    queueEntryId: nextQueueEntryId(sourceId, track.Id),
    sourceId,
    itemId: track.Id,
    name: track.Name,
    artists: artistsFromTrack(track),
    ...(track.AlbumId ? { albumId: track.AlbumId } : {}),
    ...(track.Album ? { albumName: track.Album } : {}),
    durationSeconds: duration,
    ...(typeof track.ParentIndexNumber === "number" ? { discNumber: track.ParentIndexNumber } : {}),
    ...(typeof track.IndexNumber === "number" ? { trackNumber: track.IndexNumber } : {}),
    ...(track.ImageTags?.Primary ? { imageTag: track.ImageTags.Primary } : {}),
    ...(track.ImageTags?.Primary ? { albumPrimaryImageTag: track.ImageTags.Primary } : {}),
    ...(quality?.badgeLabel ? { qualityLabel: quality.badgeLabel } : {}),
  };
}

function isQueueItem(track: PlayableMusicTrack): track is MusicQueueItem {
  return "itemId" in track && typeof track.itemId === "string";
}

function toQueueEntryFromInput(track: PlayableMusicTrack, sourceId: string): MusicQueueItem {
  if (isQueueItem(track)) {
    const resolvedSourceId = track.sourceId || sourceId;
    return {
      ...track,
      sourceId: resolvedSourceId,
      queueEntryId: track.queueEntryId || nextQueueEntryId(resolvedSourceId, track.itemId),
    };
  }
  return toQueueItem(track, sourceId);
}

function convertTrackList(list: PlayableMusicTrack[], sourceId: string): MusicQueueItem[] {
  return list.map((track) => toQueueEntryFromInput(track, sourceId));
}

function getFullTrack(entry: MusicQueueItem): MusicTrack {
  const cached = trackByKey.get(trackCacheKey(entry.sourceId, entry.itemId));
  if (cached) return cached;
  return {
    Id: entry.itemId,
    Name: entry.name,
    Type: "Audio",
    ...(entry.albumId ? { AlbumId: entry.albumId } : {}),
    ...(entry.albumName ? { Album: entry.albumName } : {}),
    Artists: entry.artists,
  };
}

function safeReport(result: Promise<void> | void): void {
  if (result instanceof Promise) {
    void result.catch(() => {});
  }
}

function buildReportPayload(
  context: PlaybackReportContext,
  position: number,
  extra?: { isPaused?: boolean; eventName?: string },
): MusicPlaybackReportPayload {
  const seconds = Number.isFinite(position) && position > 0 ? position : 0;
  const payload: MusicPlaybackReportPayload = {
    ItemId: context.entry.itemId,
    PlaySessionId: context.playSessionId,
    PositionTicks: secondsToTicks(seconds),
    IsPaused: extra?.isPaused ?? false,
    IsMuted: false,
    VolumeLevel: volume(),
  };
  const mediaSourceId = context.track.MediaSources?.[0]?.Id;
  if (mediaSourceId) payload.MediaSourceId = mediaSourceId;
  if (extra?.eventName) payload.EventName = extra.eventName;
  return payload;
}

function reportPlaybackStart(context: PlaybackReportContext, position: number): void {
  safeReport(
    musicStoreDeps.reportMusicPlaybackStart(
      context.session,
      buildReportPayload(context, position, { eventName: "PlaybackStart" }),
    ),
  );
}

function reportPlaybackProgress(
  context: PlaybackReportContext,
  position: number,
  paused: boolean,
  eventName: string,
): void {
  safeReport(
    musicStoreDeps.reportMusicPlaybackProgress(
      context.session,
      buildReportPayload(context, position, { isPaused: paused, eventName }),
    ),
  );
}

function reportPlaybackStopped(context: PlaybackReportContext, position: number): void {
  safeReport(
    musicStoreDeps.reportMusicPlaybackStopped(
      context.session,
      buildReportPayload(context, position),
    ),
  );
}

function formatEngineQualityLabel(state: AudioEngineState): string {
  const parts: string[] = [];
  if (state.format) parts.push(state.format.toUpperCase());
  if (state.sampleRate && Number.isFinite(state.sampleRate) && state.sampleRate > 0) {
    parts.push(`${Number((state.sampleRate / 1000).toFixed(2))}kHz`);
  }
  if (state.bitrate && Number.isFinite(state.bitrate) && state.bitrate > 0) {
    parts.push(`${Math.round(state.bitrate / 1000)}k`);
  }
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Focus coordination & polling
// ---------------------------------------------------------------------------

let focusCoordinator: MediaFocusCoordinator = createFocusCoordinator();

export function setMusicFocusVideoPauseHandler(
  handler: (() => Promise<void> | void) | null,
): void {
  videoPauseHandler = handler;
}

function createFocusCoordinator(): MediaFocusCoordinator {
  return new MediaFocusCoordinator({
    pauseMusic: () => pauseMusicForVideoFocus(),
    pauseVideo: () => videoPauseHandler?.(),
    onFocusChanged: (owner) => {
      musicFocusOwner.set(owner);
    },
  });
}

async function pauseMusicForVideoFocus(): Promise<void> {
  const track = currentTrack();
  if (!track) return;
  const status = playbackStatus();
  if (status !== "playing" && status !== "loading") return;
  try {
    await getAudioEngine().pause();
  } catch {
    // Pausing is best-effort; focus still moves to video.
  }
  if (currentTrack()?.queueEntryId !== track.queueEntryId) return;
  playbackStatus.set("paused");
  stopPolling();
  if (activePlaybackContext) {
    reportPlaybackProgress(activePlaybackContext, positionSeconds(), true, "Pause");
  }
}

export async function notifyVideoPlaybackStarting(): Promise<void> {
  await focusCoordinator.acquireVideoFocus();
}

export function notifyVideoPlaybackStopped(): void {
  focusCoordinator.releaseVideoFocus();
}

function ensurePolling(): void {
  const status = playbackStatus();
  if (status !== "playing" && status !== "loading") {
    stopPolling();
    return;
  }
  if (pollTimer !== null) return;
  const interval = Math.max(1, musicStoreDeps.pollIntervalMs);
  pollTimer = setInterval(() => {
    void pollMusicEngineOnce();
  }, interval);
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function pollMusicEngineOnce(): Promise<void> {
  if (pollInFlight) return;
  const generationId = currentGenerationId;
  const context = activePlaybackContext;
  if (!context || generationId === 0) return;

  pollInFlight = true;
  try {
    let state: AudioEngineState;
    try {
      state = await getAudioEngine().getState();
    } catch {
      return;
    }
    if (generationId !== currentGenerationId) return;
    if (!state || state.generationId !== generationId) return;

    if (Number.isFinite(state.positionSeconds)) {
      positionSeconds.set(Math.max(0, state.positionSeconds));
    }
    if (Number.isFinite(state.durationSeconds) && state.durationSeconds > 0) {
      durationSeconds.set(state.durationSeconds);
    }
    const liveQuality = formatEngineQualityLabel(state);
    if (liveQuality && liveQuality !== audioQualityLabel()) {
      audioQualityLabel.set(liveQuality);
    }

    if (state.eofGenerationId === generationId) {
      if (lastEofHandledGeneration !== generationId) {
        lastEofHandledGeneration = generationId;
        await handleEofAdvance();
      }
      return;
    }

    if (state.status === "error") {
      playbackStatus.set("error");
      playbackError.set(state.error || "Playback error");
      stopPolling();
      return;
    }
    if (state.status === "paused") {
      if (playbackStatus() !== "paused") {
        playbackStatus.set("paused");
        stopPolling();
      }
      return;
    }
    if (state.status === "playing") {
      if (playbackStatus() !== "playing") {
        playbackStatus.set("playing");
        ensurePolling();
      }
    }

    if (playbackStatus() === "playing") {
      const now = Date.now();
      if (now - lastProgressReportAt >= PROGRESS_REPORT_INTERVAL_MS) {
        lastProgressReportAt = now;
        reportPlaybackProgress(context, positionSeconds(), false, "TimeUpdate");
      }
    }
  } finally {
    pollInFlight = false;
  }
}

async function handleEofAdvance(): Promise<void> {
  const result = queue.next("eof");
  syncQueueSignals();
  if (result.action === "play" || result.action === "replay") {
    await loadQueueEntry(result.entry, 0);
    return;
  }
  await finishPlaybackWithoutNext();
}

async function finishPlaybackWithoutNext(): Promise<void> {
  if (activePlaybackContext) {
    reportPlaybackStopped(activePlaybackContext, positionSeconds());
    activePlaybackContext = null;
  }
  userPausedDuringLoad = false;
  ++loadGenerationCounter;
  currentGenerationId = 0;
  lastEofHandledGeneration = null;
  ++lyricsGenerationCounter;
  currentLyrics.set(emptyLyrics());
  lyricsLoading.set(false);
  stopPolling();
  try {
    await getAudioEngine().stop();
  } catch {
    // Stopping the native engine is best-effort.
  }
  currentTrack.set(null);
  playbackStatus.set("idle");
  positionSeconds.set(0);
  durationSeconds.set(0);
  audioQualityLabel.set("");
  playbackError.set(null);
  nowPlayingOpen.set(false);
  syncQueueSignals();
  focusCoordinator.releaseMusicFocus();
}

// ---------------------------------------------------------------------------
// Playback core
// ---------------------------------------------------------------------------

async function loadQueueEntry(entry: MusicQueueItem, startSeconds: number): Promise<boolean> {
  if (activePlaybackContext) {
    reportPlaybackStopped(activePlaybackContext, positionSeconds());
    activePlaybackContext = null;
  }

  const generationId = ++loadGenerationCounter;
  currentGenerationId = generationId;
  lastEofHandledGeneration = null;
  userPausedDuringLoad = false;

  currentTrack.set(entry);
  queueEntries.set(queue.getEntries());
  playbackStatus.set("loading");
  playbackError.set(null);
  const start = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
  positionSeconds.set(start);
  durationSeconds.set(entry.durationSeconds > 0 ? entry.durationSeconds : 0);
  audioQualityLabel.set(entry.qualityLabel ?? "");
  lastProgressReportAt = Date.now();
  stopPolling();

  const lyricsGeneration = ++lyricsGenerationCounter;
  currentLyrics.set(emptyLyrics());
  lyricsLoading.set(true);

  const resolved = musicStoreDeps.resolveSession({ sourceId: entry.sourceId });
  if (!resolved) {
    if (generationId !== currentGenerationId) return false;
    lyricsLoading.set(false);
    playbackStatus.set("error");
    playbackError.set("Music server session is unavailable");
    stopPolling();
    return false;
  }
  const session = resolved.session;
  const track = getFullTrack(entry);
  if (!audioQualityLabel()) {
    const quality = extractAudioQuality(track);
    if (quality?.badgeLabel) audioQualityLabel.set(quality.badgeLabel);
  }

  const playSessionId = `music-${Date.now()}-${generationId}`;
  const context: PlaybackReportContext = { session, entry, track, playSessionId };
  activePlaybackContext = context;

  void musicStoreDeps
    .fetchTrackLyrics(session, track)
    .then((result) => {
      if (lyricsGeneration !== lyricsGenerationCounter) return;
      currentLyrics.set(result ?? emptyLyrics());
      lyricsLoading.set(false);
    })
    .catch(() => {
      if (lyricsGeneration !== lyricsGenerationCounter) return;
      currentLyrics.set(emptyLyrics());
      lyricsLoading.set(false);
    });

  const focusRequest = focusCoordinator.requestMusicFocus();
  if (focusRequest) {
    await focusRequest;
    if (generationId !== currentGenerationId) return false;
  }

  const url = buildTrackStreamUrl(session, track, playSessionId);
  const engine = getAudioEngine();
  let loadResult: { ok: boolean; error?: string };
  try {
    loadResult = await engine.load({
      url,
      generationId,
      ...(start > 0 ? { startSeconds: start } : {}),
      replaygain: "track",
    });
  } catch (err) {
    loadResult = { ok: false, error: errorText(err) };
  }
  if (generationId !== currentGenerationId) return false;
  if (!loadResult.ok) {
    playbackStatus.set("error");
    playbackError.set(loadResult.error || "Audio engine failed to load track");
    stopPolling();
    return false;
  }

  const shouldStayPaused =
    userPausedDuringLoad || focusCoordinator.getOwner() === "video";
  if (shouldStayPaused) {
    playbackStatus.set("paused");
    stopPolling();
    try {
      await engine.pause();
    } catch {
      // Paused state is still preserved in the store.
    }
    if (generationId !== currentGenerationId) return false;
    if (activePlaybackContext === context) {
      reportPlaybackProgress(context, positionSeconds(), true, "Pause");
    }
    return true;
  }

  let played = false;
  try {
    played = await engine.play();
  } catch {
    played = false;
  }
  if (generationId !== currentGenerationId) return false;
  if (!played) {
    playbackStatus.set("error");
    playbackError.set("Audio engine could not start playback");
    stopPolling();
    return false;
  }
  playbackStatus.set("playing");
  lastProgressReportAt = Date.now();
  reportPlaybackStart(context, start);
  ensurePolling();
  return true;
}

async function applyNextResult(result: MusicQueueNextResult): Promise<void> {
  syncQueueSignals();
  if (result.action === "play" || result.action === "replay") {
    await loadQueueEntry(result.entry, 0);
    return;
  }
  await finishPlaybackWithoutNext();
}

function resolveDefaultSourceId(sourceId?: string): string {
  if (sourceId) return sourceId;
  const selected = selectedMusicServerId();
  if (selected) return selected;
  return musicStoreDeps.activeServerId() ?? musicServers()[0]?.id ?? "";
}

export function musicServerForSource(sourceId?: string): MusicServerEntry | null {
  const entries = musicServers();
  if (sourceId) {
    const discovered = entries.find((entry) => entry.id === sourceId);
    if (discovered) return discovered;
    const saved = musicStoreDeps.listServers().find((server) => server.id === sourceId);
    if (saved) {
      return {
        id: saved.id,
        name: saved.name,
        kind: resolveServerKind(saved),
        userId: saved.userId,
        server: saved,
        views: [],
      };
    }
  }
  return selectedMusicServer() ?? entries[0] ?? null;
}

export function musicImageUrl(
  itemId: string | undefined,
  imageTag: string | undefined,
  server: EmbyServerConfig | null | undefined,
  maxWidth = 480,
): string | null {
  if (!itemId || !server) return null;
  const baseUrl = resolveActiveRouteUrl(server);
  if (!baseUrl) return null;
  return buildImageUrl(baseUrl, itemId, "Primary", imageTag, maxWidth, resolveServerKind(server));
}

export function currentMusicCoverUrl(track: MusicQueueItem | null = currentTrack()): string | null {
  if (!track) return null;
  const server = musicServerForSource(track.sourceId)?.server ?? activeServer() ?? undefined;
  const artItemId = track.albumId || track.itemId;
  const tag = track.albumPrimaryImageTag ?? track.imageTag;
  return musicImageUrl(artItemId, tag, server, 512);
}

// ---------------------------------------------------------------------------
// Discovery & browse actions
// ---------------------------------------------------------------------------

export async function refreshMusicDiscovery(): Promise<MusicServerEntry[]> {
  const seq = ++discoveryRequestSeq;
  const servers = musicStoreDeps.listServers();
  const results = await Promise.all(
    servers.map(async (server): Promise<MusicServerEntry | null> => {
      try {
        const resolved = musicStoreDeps.resolveSession({
          sourceId: server.id,
          userId: server.userId,
        });
        if (!resolved) return null;
        const views = (await musicStoreDeps.fetchMusicViews(resolved.session)).filter(
          isMusicLibraryView,
        );
        if (views.length === 0) return null;
        return {
          id: server.id,
          name: server.name,
          kind: resolveServerKind(server),
          userId: server.userId,
          server,
          views,
        };
      } catch {
        return null;
      }
    }),
  );
  if (seq !== discoveryRequestSeq) return musicServers();

  const entries = results.filter((entry): entry is MusicServerEntry => entry !== null);
  musicServers.set(entries);
  if (entries.length === 0) {
    selectedMusicServerId.set("");
    selectedMusicViewId.set("");
    ++browseRequestSeq;
    resetPlaylistCache();
    albums.set([]);
    artists.set([]);
    tracks.set([]);
    favoriteTracks.set([]);
    setLoadingFlag("browse", false);
    musicError.set(null);
    return entries;
  }

  const previousSelectedId = selectedMusicServerId();
  const current = entries.find((entry) => entry.id === previousSelectedId);
  if (!current) {
    const activeId = musicStoreDeps.activeServerId();
    const next = entries.find((entry) => entry.id === activeId) ?? entries[0];
    if (next.id !== previousSelectedId) resetPlaylistCache();
    selectedMusicServerId.set(next.id);
    selectedMusicViewId.set(next.views[0]?.Id ?? "");
  } else if (!current.views.some((view) => view.Id === selectedMusicViewId())) {
    selectedMusicViewId.set(current.views[0]?.Id ?? "");
  }

  await refreshMusicBrowse();
  return musicServers();
}

export async function refreshMusicBrowse(): Promise<void> {
  const seq = ++browseRequestSeq;
  const entry =
    musicServers().find((candidate) => candidate.id === selectedMusicServerId()) ??
    musicServers()[0] ??
    null;
  if (!entry) {
    setLoadingFlag("browse", false);
    albums.set([]);
    artists.set([]);
    tracks.set([]);
    playlists.set([]);
    favoriteTracks.set([]);
    return;
  }
  if (selectedMusicServerId() !== entry.id) {
    resetPlaylistCache();
    selectedMusicServerId.set(entry.id);
  }
  let viewId = selectedMusicViewId();
  if (!entry.views.some((view) => view.Id === viewId)) {
    viewId = entry.views[0]?.Id ?? "";
    selectedMusicViewId.set(viewId);
  }

  const resolved = musicStoreDeps.resolveSession({ sourceId: entry.id });
  if (!resolved) {
    setLoadingFlag("browse", false);
    musicError.set("Music server session is unavailable");
    return;
  }
  const session = resolved.session;
  const tab = musicSubTab();
  const sortBy = musicSortBy();
  const term = musicFilterQuery().trim();

  setLoadingFlag("browse", true);
  musicError.set(null);
  try {
    if (tab === "albums") {
      const list = await musicStoreDeps.fetchMusicAlbums(session, {
        parentId: viewId || undefined,
        sortBy,
        searchTerm: term || undefined,
      });
      if (seq !== browseRequestSeq) return;
      albums.set(list);
    } else if (tab === "artists") {
      const list = await musicStoreDeps.fetchMusicArtists(session, {
        parentId: viewId || undefined,
        searchTerm: term || undefined,
      });
      if (seq !== browseRequestSeq) return;
      artists.set(list);
    } else if (tab === "tracks") {
      const list = await musicStoreDeps.fetchMusicTracks(session, {
        parentId: viewId || undefined,
        sortBy,
        searchTerm: term || undefined,
      });
      if (seq !== browseRequestSeq) return;
      rememberTracks(entry.id, list);
      tracks.set(list);
    } else if (tab === "playlists") {
      const list = await musicStoreDeps.fetchMusicPlaylists(session);
      if (seq !== browseRequestSeq) return;
      playlistsLoadedForSource = term ? null : entry.id;
      const query = term.toLowerCase();
      playlists.set(
        query ? list.filter((playlist) => playlist.Name.toLowerCase().includes(query)) : list,
      );
    } else {
      const list = await musicStoreDeps.fetchMusicTracks(session, {
        parentId: viewId || undefined,
        favoritesOnly: true,
        sortBy,
        searchTerm: term || undefined,
      });
      if (seq !== browseRequestSeq) return;
      rememberTracks(entry.id, list);
      favoriteTracks.set(list);
    }
    if (seq !== browseRequestSeq) return;
    setLoadingFlag("browse", false);
  } catch (err) {
    if (seq !== browseRequestSeq) return;
    musicError.set(errorText(err));
    setLoadingFlag("browse", false);
  }
}

export async function ensurePlaylistsLoaded(sourceId?: string): Promise<void> {
  const targetId = resolvePlaylistServerId(sourceId);
  if (!targetId || playlistsLoadedForSource === targetId) return;
  const resolved = musicStoreDeps.resolveSession({ sourceId: targetId });
  if (!resolved) return;
  const seq = ++playlistsRequestSeq;
  try {
    const list = await musicStoreDeps.fetchMusicPlaylists(resolved.session);
    if (seq !== playlistsRequestSeq) return;
    playlists.set(list);
    playlistsLoadedForSource = targetId;
  } catch (err) {
    if (seq !== playlistsRequestSeq) return;
    musicError.set(errorText(err));
  }
}

export function syncMusicToActiveServer(serverId?: string): void {
  closeMusicDetail();
  const targetId = serverId || musicStoreDeps.activeServerId() || "";
  if (!targetId) return;
  const entry = musicServers().find((candidate) => candidate.id === targetId);
  if (!entry) return;
  if (selectedMusicServerId() !== entry.id) {
    resetPlaylistCache();
    selectedMusicServerId.set(entry.id);
    selectedMusicViewId.set(entry.views[0]?.Id ?? "");
    return;
  }
  if (!entry.views.some((view) => view.Id === selectedMusicViewId())) {
    selectedMusicViewId.set(entry.views[0]?.Id ?? "");
  }
}

export async function selectMusicServer(serverId: string): Promise<void> {
  const entry = musicServers().find((candidate) => candidate.id === serverId);
  if (!entry) return;
  if (selectedMusicServerId() !== entry.id) resetPlaylistCache();
  selectedMusicServerId.set(entry.id);
  if (!entry.views.some((view) => view.Id === selectedMusicViewId())) {
    selectedMusicViewId.set(entry.views[0]?.Id ?? "");
  }
  await refreshMusicBrowse();
}

export async function selectMusicView(viewId: string): Promise<void> {
  selectedMusicViewId.set(viewId);
  await refreshMusicBrowse();
}

export async function setMusicSubTab(tab: MusicSubTab): Promise<void> {
  musicSubTab.set(tab);
  await refreshMusicBrowse();
}

export async function setMusicSortBy(sortBy: MusicSortBy): Promise<void> {
  musicSortBy.set(sortBy);
  await refreshMusicBrowse();
}

export async function setMusicFilterQuery(query: string): Promise<void> {
  musicFilterQuery.set(query);
  await refreshMusicBrowse();
}

// ---------------------------------------------------------------------------
// Detail drill-down actions
// ---------------------------------------------------------------------------

function resolveDetailSourceId(sourceId?: string): string {
  if (sourceId) return sourceId;
  const selected = selectedMusicServerId();
  if (selected) return selected;
  return musicStoreDeps.activeServerId() ?? musicServers()[0]?.id ?? "";
}

export async function openAlbumDetail(album: MusicAlbum, sourceId?: string): Promise<void> {
  const seq = ++detailRequestSeq;
  activeMusicDetail.set({ kind: "album", album, tracks: [] });
  const serverId = resolveDetailSourceId(sourceId);
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    musicError.set("Music server session is unavailable");
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicError.set(null);
  try {
    const raw = await musicStoreDeps.fetchAlbumTracks(resolved.session, album.Id);
    if (seq !== detailRequestSeq) return;
    const list = sortAlbumTracks(raw);
    rememberTracks(serverId, list);
    activeMusicDetail.set({ kind: "album", album, tracks: list });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicError.set(errorText(err));
    setLoadingFlag("detail", false);
  }
}

export async function openArtistDetail(artist: MusicArtist, sourceId?: string): Promise<void> {
  const seq = ++detailRequestSeq;
  activeMusicDetail.set({ kind: "artist", artist, albums: [], topTracks: [] });
  const serverId = resolveDetailSourceId(sourceId);
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    musicError.set("Music server session is unavailable");
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicError.set(null);
  try {
    const [artistAlbums, topTracks] = await Promise.all([
      musicStoreDeps.fetchMusicAlbums(resolved.session, { artistId: artist.Id }),
      musicStoreDeps.fetchArtistTopTracks(resolved.session, artist.Id),
    ]);
    if (seq !== detailRequestSeq) return;
    rememberTracks(serverId, topTracks);
    activeMusicDetail.set({
      kind: "artist",
      artist,
      albums: artistAlbums,
      topTracks,
    });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicError.set(errorText(err));
    setLoadingFlag("detail", false);
  }
}

export async function openPlaylistDetail(
  playlist: MusicPlaylist,
  sourceId?: string,
): Promise<void> {
  const seq = ++detailRequestSeq;
  activeMusicDetail.set({ kind: "playlist", playlist, tracks: [] });
  const serverId = resolveDetailSourceId(sourceId);
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    musicError.set("Music server session is unavailable");
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicError.set(null);
  try {
    const list = await musicStoreDeps.fetchPlaylistTracks(resolved.session, playlist.Id);
    if (seq !== detailRequestSeq) return;
    rememberTracks(serverId, list);
    activeMusicDetail.set({ kind: "playlist", playlist, tracks: list });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicError.set(errorText(err));
    setLoadingFlag("detail", false);
  }
}

export function closeMusicDetail(): void {
  ++detailRequestSeq;
  activeMusicDetail.set(null);
  setLoadingFlag("detail", false);
}

// ---------------------------------------------------------------------------
// Queue & playback actions
// ---------------------------------------------------------------------------

export async function playAlbumAt(
  list: PlayableMusicTrack[],
  startIndex = 0,
  sourceId = "",
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const items = convertTrackList(list, targetSourceId);
  queue.setContextQueue(items, startIndex);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) {
    await finishPlaybackWithoutNext();
    return;
  }
  await loadQueueEntry(entry, 0);
}

export async function playPlaylistAt(
  list: PlayableMusicTrack[],
  startIndex = 0,
  sourceId = "",
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const items = convertTrackList(list, targetSourceId);
  queue.setContextQueue(items, startIndex);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) {
    await finishPlaybackWithoutNext();
    return;
  }
  await loadQueueEntry(entry, 0);
}

export async function playSingleTrack(
  track: PlayableMusicTrack,
  sourceId = "",
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const item = toQueueEntryFromInput(track, targetSourceId);
  queue.playSingle(item);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) return;
  await loadQueueEntry(entry, 0);
}

export function playNextTrack(track: PlayableMusicTrack, sourceId = ""): MusicQueueItem {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const entry = queue.playNext(toQueueEntryFromInput(track, targetSourceId));
  syncQueueSignals();
  return entry;
}

export function appendTrackToQueue(track: PlayableMusicTrack, sourceId = ""): MusicQueueItem {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const entry = queue.appendToQueue(toQueueEntryFromInput(track, targetSourceId));
  syncQueueSignals();
  return entry;
}

export async function removeQueueEntry(queueEntryId: string): Promise<boolean> {
  const wasCurrent = queue.getCurrent()?.queueEntryId === queueEntryId;
  const beforeGeneration = queue.getGenerationId();
  const removed = queue.removeEntry(queueEntryId);
  if (!removed) return false;
  syncQueueSignals();
  if (!wasCurrent) return true;
  const entry = queue.getCurrent();
  if (entry && queue.getGenerationId() !== beforeGeneration) {
    await loadQueueEntry(entry, 0);
  } else if (!entry) {
    await finishPlaybackWithoutNext();
  }
  return true;
}

export async function jumpToQueueEntry(queueEntryId: string): Promise<boolean> {
  if (!queue.jumpToEntry(queueEntryId)) return false;
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (entry) await loadQueueEntry(entry, 0);
  return true;
}

export async function togglePlayPause(): Promise<boolean> {
  const track = currentTrack();
  if (!track) return false;
  const status = playbackStatus();
  if (status === "error" || status === "idle") {
    return retryCurrentTrack();
  }
  const engine = getAudioEngine();
  if (status === "loading") {
    userPausedDuringLoad = true;
    playbackStatus.set("paused");
    stopPolling();
    if (activePlaybackContext) {
      reportPlaybackProgress(activePlaybackContext, positionSeconds(), true, "Pause");
    }
    return true;
  }
  if (status === "playing") {
    let paused = false;
    try {
      paused = await engine.pause();
    } catch {
      paused = false;
    }
    if (!paused) return false;
    if (currentTrack()?.queueEntryId !== track.queueEntryId) return true;
    playbackStatus.set("paused");
    stopPolling();
    if (activePlaybackContext) {
      reportPlaybackProgress(activePlaybackContext, positionSeconds(), true, "Pause");
    }
    return true;
  }

  let played = false;
  try {
    played = await engine.play();
  } catch {
    played = false;
  }
  if (!played) return false;
  if (currentTrack()?.queueEntryId !== track.queueEntryId) return true;
  userPausedDuringLoad = false;
  playbackStatus.set("playing");
  const focusRequest = focusCoordinator.requestMusicFocus();
  if (focusRequest) {
    await focusRequest;
    if (currentTrack()?.queueEntryId !== track.queueEntryId) return true;
  }
  ensurePolling();
  if (activePlaybackContext) {
    reportPlaybackProgress(activePlaybackContext, positionSeconds(), false, "Unpause");
  }
  return true;
}

export async function skipNext(): Promise<void> {
  if (!queue.getCurrent()) return;
  const result = queue.next("manual");
  await applyNextResult(result);
}

export async function skipPrevious(): Promise<void> {
  const current = queue.getCurrent();
  if (!current) return;
  const result = queue.previous(positionSeconds());
  if (result.action === "restart") {
    if (result.entry.queueEntryId === current.queueEntryId) {
      let seeked = false;
      try {
        seeked = await getAudioEngine().seek(0);
      } catch {
        seeked = false;
      }
      if (seeked) {
        positionSeconds.set(0);
        if (activePlaybackContext) {
          reportPlaybackProgress(
            activePlaybackContext,
            0,
            playbackStatus() !== "playing",
            "Seek",
          );
        }
      }
    } else {
      syncQueueSignals();
      await loadQueueEntry(result.entry, 0);
    }
    return;
  }
  if (result.action === "play") {
    syncQueueSignals();
    await loadQueueEntry(result.entry, 0);
    return;
  }
  await finishPlaybackWithoutNext();
}

export async function seekMusic(seconds: number): Promise<boolean> {
  if (!currentTrack()) return false;
  if (!Number.isFinite(seconds)) return false;
  const duration = durationSeconds();
  const target =
    duration > 0 ? Math.max(0, Math.min(seconds, duration)) : Math.max(0, seconds);
  let seeked = false;
  try {
    seeked = await getAudioEngine().seek(target);
  } catch {
    seeked = false;
  }
  if (!seeked) return false;
  positionSeconds.set(target);
  if (activePlaybackContext) {
    reportPlaybackProgress(
      activePlaybackContext,
      target,
      playbackStatus() !== "playing",
      "Seek",
    );
  }
  return true;
}

export async function setMusicVolume(vol: number): Promise<boolean> {
  if (!Number.isFinite(vol)) return false;
  const clamped = Math.max(0, Math.min(100, vol));
  volume.set(clamped);
  let applied = false;
  try {
    applied = await getAudioEngine().setVolume(clamped);
  } catch {
    applied = false;
  }
  return applied;
}

export function toggleShuffle(): boolean {
  queue.setShuffle(!queue.isShuffleEnabled());
  syncQueueSignals();
  return queue.isShuffleEnabled();
}

const REPEAT_ORDER: readonly RepeatMode[] = ["off", "all", "one"];

export function cycleRepeatMode(): RepeatMode {
  const current = queue.getRepeatMode();
  const index = REPEAT_ORDER.indexOf(current);
  const next = REPEAT_ORDER[(index + 1) % REPEAT_ORDER.length];
  queue.setRepeatMode(next);
  syncQueueSignals();
  return next;
}

export async function stopMusicSession(): Promise<void> {
  await finishPlaybackWithoutNext();
  queue.clear();
  syncQueueSignals();
  nowPlayingOpen.set(false);
}

export async function retryCurrentTrack(): Promise<boolean> {
  const track = currentTrack();
  if (!track) return false;
  return loadQueueEntry(track, positionSeconds());
}

export async function toggleTrackFavorite(track: MusicTrack, sourceId: string): Promise<boolean> {
  if (!track?.Id) return false;
  const resolved = musicStoreDeps.resolveSession({ sourceId });
  if (!resolved) return false;
  const nextFavorite = track.UserData?.IsFavorite !== true;
  try {
    await musicStoreDeps.setItemFavorite(resolved.session, track.Id, nextFavorite);
  } catch {
    return false;
  }
  applyFavoriteState(track.Id, nextFavorite, track);
  return true;
}

function patchTracksFavorite(
  list: MusicTrack[],
  itemId: string,
  favorite: boolean,
): MusicTrack[] {
  let changed = false;
  const patched = list.map((item) => {
    if (item.Id !== itemId) return item;
    changed = true;
    return {
      ...item,
      UserData: { ...(item.UserData ?? {}), IsFavorite: favorite },
    };
  });
  return changed ? patched : list;
}

function applyFavoriteState(itemId: string, favorite: boolean, track: MusicTrack): void {
  tracks.update((list) => patchTracksFavorite(list, itemId, favorite));
  favoriteTracks.update((list) => {
    const patched = patchTracksFavorite(list, itemId, favorite);
    if (!favorite) return patched.filter((item) => item.Id !== itemId);
    if (patched.some((item) => item.Id === itemId)) return patched;
    if (musicSubTab() !== "favorites") return list;
    const favored: MusicTrack = {
      ...track,
      UserData: { ...(track.UserData ?? {}), IsFavorite: true },
    };
    return [favored, ...list];
  });
  const detail = activeMusicDetail();
  if (!detail) return;
  if (detail.kind === "album") {
    activeMusicDetail.set({
      ...detail,
      tracks: patchTracksFavorite(detail.tracks, itemId, favorite),
    });
  } else if (detail.kind === "artist") {
    activeMusicDetail.set({
      ...detail,
      topTracks: patchTracksFavorite(detail.topTracks, itemId, favorite),
    });
  } else if (detail.kind === "playlist") {
    activeMusicDetail.set({
      ...detail,
      tracks: patchTracksFavorite(detail.tracks, itemId, favorite),
    });
  }
}

// ---------------------------------------------------------------------------
// Playlist mutation actions
// ---------------------------------------------------------------------------

function resolvePlaylistServerId(sourceId?: string): string {
  if (sourceId) return sourceId;
  return (
    selectedMusicServerId() ||
    musicStoreDeps.activeServerId() ||
    musicServers()[0]?.id ||
    ""
  );
}

function markServerPlaylistReadOnly(serverId: string): void {
  if (!serverId) return;
  playlistReadOnlyByServer.update((map) =>
    map[serverId] ? map : { ...map, [serverId]: true },
  );
}

function isPlaylistPermissionError(err: unknown): boolean {
  if (err instanceof PlaylistPermissionError) return true;
  return Boolean(
    err &&
      typeof err === "object" &&
      "name" in err &&
      err.name === "PlaylistPermissionError",
  );
}

function playlistErrorResult(serverId: string, err: unknown): MusicPlaylistMutationResult {
  if (isPlaylistPermissionError(err)) {
    markServerPlaylistReadOnly(serverId);
    return { ok: false, readOnly: true };
  }
  return {
    ok: false,
    readOnly: playlistReadOnlyByServer()[serverId] === true,
    error: errorText(err),
  };
}

export async function createPlaylistAction(
  name: string,
  initialItemIds: string[] = [],
  sourceId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    return { ok: false, readOnly: false, error: "Music server session is unavailable" };
  }
  try {
    const created = await musicStoreDeps.createMusicPlaylist(
      resolved.session,
      name,
      initialItemIds,
    );
    if (created?.Id) {
      playlists.update((list) =>
        list.some((playlist) => playlist.Id === created.Id) ? list : [...list, created],
      );
    }
    return { ok: true, readOnly: false, playlist: created };
  } catch (err) {
    return playlistErrorResult(serverId, err);
  }
}

export async function addTrackToPlaylistAction(
  playlistId: string,
  itemIds: string[],
  sourceId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    return { ok: false, readOnly: false, error: "Music server session is unavailable" };
  }
  try {
    await musicStoreDeps.addTracksToPlaylist(resolved.session, playlistId, itemIds);
    return { ok: true, readOnly: false };
  } catch (err) {
    return playlistErrorResult(serverId, err);
  }
}

export async function removeTrackFromPlaylistAction(
  playlistId: string,
  entryId: string,
  sourceId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = serverId ? musicStoreDeps.resolveSession({ sourceId: serverId }) : null;
  if (!resolved) {
    return { ok: false, readOnly: false, error: "Music server session is unavailable" };
  }
  try {
    await musicStoreDeps.removeTracksFromPlaylist(resolved.session, playlistId, [entryId]);
    const detail = activeMusicDetail();
    if (detail && detail.kind === "playlist" && detail.playlist.Id === playlistId) {
      activeMusicDetail.set({
        ...detail,
        tracks: detail.tracks.filter((track) => track.PlaylistItemId !== entryId),
      });
    }
    return { ok: true, readOnly: false };
  } catch (err) {
    return playlistErrorResult(serverId, err);
  }
}

// ---------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------

export function setMusicStoreEngineForTest(engine: AudioEngine | null): void {
  testEngine = engine;
}

export function setMusicStoreDepsForTest(overrides: Partial<MusicStoreDeps>): void {
  musicStoreDeps = { ...defaultMusicStoreDeps, ...overrides };
}

export function resetMusicStoreForTest(): void {
  stopPolling();
  pollInFlight = false;
  loadGenerationCounter = 0;
  currentGenerationId = 0;
  lastEofHandledGeneration = null;
  lyricsGenerationCounter = 0;
  activePlaybackContext = null;
  lastProgressReportAt = 0;
  ++discoveryRequestSeq;
  ++browseRequestSeq;
  ++detailRequestSeq;
  playlistsLoadedForSource = null;
  ++playlistsRequestSeq;
  userPausedDuringLoad = false;
  videoPauseHandler = null;
  queue = new MusicQueueEngine();
  queueItemCounter = 0;
  trackByKey.clear();
  browseLoadingFlag = false;
  detailLoadingFlag = false;
  testEngine = null;
  defaultEngine = null;
  musicStoreDeps = { ...defaultMusicStoreDeps };
  focusCoordinator = createFocusCoordinator();
  musicFocusOwner.set("none");
  musicServers.set([]);
  selectedMusicServerId.set("");
  selectedMusicViewId.set("");
  musicSubTab.set("albums");
  musicSortBy.set("SortName");
  musicFilterQuery.set("");
  albums.set([]);
  artists.set([]);
  tracks.set([]);
  playlists.set([]);
  favoriteTracks.set([]);
  musicLoading.set(false);
  musicError.set(null);
  playlistReadOnlyByServer.set({});
  activeMusicDetail.set(null);
  currentTrack.set(null);
  queueEntries.set([]);
  playbackStatus.set("idle");
  positionSeconds.set(0);
  durationSeconds.set(0);
  volume.set(100);
  shuffleEnabled.set(false);
  repeatMode.set("off");
  audioQualityLabel.set("");
  playbackError.set(null);
  nowPlayingOpen.set(false);
  currentLyrics.set(emptyLyrics());
  lyricsLoading.set(false);
}
