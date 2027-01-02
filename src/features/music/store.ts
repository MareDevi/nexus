import { computed, signal } from "nsh";
import { t, type TranslationKey } from "nsh/i18n";
import { logger } from "../../lib/logger";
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
  fetchMusicPlaylistsPage,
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
  MUSIC_BROWSE_PAGE_SIZE,
  sortAlbumTracks,
  type MusicAlbum,
  type MusicArtist,
  type MusicLyricsResult,
  type MusicPlaybackReportPayload,
  type MusicPlaylist,
  type MusicPlaylistPage,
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
import {
  MediaFocusCoordinator,
  type AcquireVideoFocusResult,
} from "./focusCoordinator";
import {
  MusicQueueEngine,
  type MusicQueueNextResult,
  type MusicQueueSnapshot,
} from "./queue";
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

export interface MusicSourceRef {
  sourceId: string;
  userId?: string;
  accountGeneration?: number;
}

export interface MusicError {
  key: TranslationKey;
  params?: Record<string, string | number>;
  raw?: string;
}

export interface MusicDetailOrigin {
  sourceId: string;
  userId?: string;
  accountGeneration?: number;
}

export type ActiveMusicDetail =
  | ({ kind: "album"; album: MusicAlbum; tracks: MusicTrack[] } & MusicDetailOrigin)
  | ({
      kind: "artist";
      artist: MusicArtist;
      albums: MusicAlbum[];
      topTracks: MusicTrack[];
    } & MusicDetailOrigin)
  | ({ kind: "playlist"; playlist: MusicPlaylist; tracks: MusicTrack[] } & MusicDetailOrigin);

export interface MusicPlaylistMutationResult {
  ok: boolean;
  readOnly: boolean;
  playlist?: MusicPlaylist;
  error?: string;
  errorInfo?: MusicError;
}

export type MusicDiscoverySourceStatus = "success" | "empty" | "failed";

export interface MusicDiscoverySourceState {
  sourceId: string;
  name: string;
  userId?: string;
  status: MusicDiscoverySourceStatus;
  error?: MusicError;
}

export interface MusicBrowseSnapshot {
  key: string;
  sourceId: string;
  userId: string;
  viewId: string;
  tab: MusicSubTab;
  sortBy: MusicSortBy;
  searchTerm: string;
  accountGeneration: number;
  nextStartIndex: number;
  hasMore: boolean;
}

export interface MusicPlaylistPickerState {
  open: boolean;
  sourceId: string;
  userId?: string;
  accountGeneration?: number;
  itemIds: string[];
  playlists: MusicPlaylist[];
  loading: boolean;
  submitting: boolean;
  error: MusicError | null;
  readOnly: boolean;
}

export type PlayableMusicTrack = MusicTrack | MusicQueueItem;

interface ResolvedMusicSession {
  session: MediaSessionAuth;
  accountGeneration?: number;
}

export interface MusicStoreDeps {
  listServers: () => EmbyServerConfig[];
  activeServerId: () => string | null;
  resolveSession: (ref: { sourceId: string; userId?: string }) => ResolvedMusicSession | null;
  fetchMusicViews: typeof fetchMusicViews;
  fetchMusicAlbums: typeof fetchMusicAlbums;
  fetchAlbumTracks: typeof fetchAlbumTracks;
  fetchMusicArtists: typeof fetchMusicArtists;
  fetchArtistTopTracks: typeof fetchArtistTopTracks;
  fetchMusicTracks: typeof fetchMusicTracks;
  fetchMusicPlaylists: typeof fetchMusicPlaylists;
  fetchMusicPlaylistsPage: typeof fetchMusicPlaylistsPage;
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
  fetchMusicPlaylistsPage,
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
export const musicDiscoveryStates = signal<Record<string, MusicDiscoverySourceState>>({});
export const musicDiscoveryLoading = signal<boolean>(false);
export const failedMusicDiscoverySources = computed<MusicDiscoverySourceState[]>(() =>
  Object.values(musicDiscoveryStates()).filter((state) => state.status === "failed"),
);
export const emptyMusicDiscoverySources = computed<MusicDiscoverySourceState[]>(() =>
  Object.values(musicDiscoveryStates()).filter((state) => state.status === "empty"),
);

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
export const musicBrowseError = signal<MusicError | null>(null);
// Kept as an alias for existing callers; browse and detail errors are isolated.
export const musicError = musicBrowseError;
export const musicDetailError = signal<MusicError | null>(null);
export const musicBrowseSnapshot = signal<MusicBrowseSnapshot | null>(null);
export const musicBrowseHasMore = computed<boolean>(
  () => musicBrowseSnapshot()?.hasMore ?? false,
);
export const musicBrowseLoadingMore = signal<boolean>(false);
export const musicBrowseMoreError = signal<MusicError | null>(null);
export const musicBrowseStale = signal<boolean>(false);
export const musicFilteredPlaylists = computed<MusicPlaylist[]>(() => {
  const query = musicFilterQuery().trim().toLowerCase();
  const list = playlists();
  if (!query) return list;
  return list.filter((playlist) => (playlist.Name ?? "").toLowerCase().includes(query));
});
export const playlistReadOnlyByServer = signal<Record<string, boolean>>({});
export const musicPlaylistPicker = signal<MusicPlaylistPickerState>({
  open: false,
  sourceId: "",
  itemIds: [],
  playlists: [],
  loading: false,
  submitting: false,
  error: null,
  readOnly: false,
});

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
export const playbackErrorInfo = signal<MusicError | null>(null);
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
let browseMoreRequestSeq = 0;
let detailRequestSeq = 0;
let pickerRequestSeq = 0;
let finishSessionSeq = 0;
let browseLoadingFlag = false;
let detailLoadingFlag = false;
let playlistsLoadedForSource: string | null = null;
let playlistsRequestSeq = 0;
let userPausedDuringLoad = false;
let videoPauseHandler: (() => Promise<void> | void) | null = null;

const TRACK_CACHE_LIMIT = 1500;

class BoundedTrackCache {
  private readonly store = new Map<string, MusicTrack>();

  get(key: string): MusicTrack | undefined {
    const value = this.store.get(key);
    if (!value) return undefined;
    this.store.delete(key);
    this.store.set(key, value);
    return value;
  }

  set(key: string, value: MusicTrack): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= TRACK_CACHE_LIMIT) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, value);
  }

  delete(key: string): void {
    this.store.delete(key);
  }

  keys(): string[] {
    return Array.from(this.store.keys());
  }

  size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

const trackCache = new BoundedTrackCache();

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

function rawErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function makeMusicError(key: TranslationKey, err?: unknown): MusicError {
  const raw = err === undefined ? undefined : rawErrorText(err);
  if (err !== undefined) {
    logger.error("library", `music request failed: ${key}`, {
      code: "music.request_failed",
      err,
    });
  }
  return raw ? { key, raw } : { key };
}

export function localizeMusicError(error: MusicError | null | undefined): string | null {
  if (!error) return null;
  return t(error.key, error.params as never);
}

function setPlaybackError(error: MusicError | null): void {
  playbackErrorInfo.set(error);
  playbackError.set(localizeMusicError(error));
}

function resolveUserIdForSource(sourceId: string): string {
  if (!sourceId) return "";
  const entry = musicServers().find((candidate) => candidate.id === sourceId);
  if (entry?.userId) return entry.userId;
  const saved = musicStoreDeps.listServers().find((server) => server.id === sourceId);
  if (saved?.userId) return saved.userId;
  try {
    return musicStoreDeps.resolveSession({ sourceId })?.session.userId ?? "";
  } catch {
    return "";
  }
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

function clearMusicBrowseLists(): void {
  albums.set([]);
  artists.set([]);
  tracks.set([]);
  playlists.set([]);
  favoriteTracks.set([]);
  musicBrowseSnapshot.set(null);
  musicBrowseLoadingMore.set(false);
  musicBrowseMoreError.set(null);
  ++browseMoreRequestSeq;
  resetPlaylistCache();
}

function invalidateBrowseForSourceSwitch(): void {
  ++browseRequestSeq;
  clearMusicBrowseLists();
  musicBrowseError.set(null);
  musicBrowseStale.set(false);
  closeMusicDetail();
}

function browseKey(query: Omit<MusicBrowseSnapshot, "key" | "nextStartIndex" | "hasMore">): string {
  return [
    query.sourceId,
    query.userId,
    query.viewId,
    query.tab,
    query.sortBy,
    query.searchTerm,
    query.accountGeneration,
  ].join("\u0000");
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

function trackCacheKey(userId: string | undefined, sourceId: string, itemId: string): string {
  return `${userId ?? ""}\u0000${sourceId}\u0000${itemId}`;
}

function rememberTracks(sourceId: string, list: MusicTrack[], userId?: string): void {
  if (!sourceId) return;
  const account = userId ?? resolveUserIdForSource(sourceId);
  for (const track of list) {
    if (track && typeof track.Id === "string" && track.Id) {
      trackCache.set(trackCacheKey(account, sourceId, track.Id), track);
    }
  }
}

export function evictMusicSourceCache(sourceId: string, userId?: string): void {
  if (!sourceId) return;
  for (const key of trackCache.keys()) {
    const parts = key.split("\u0000");
    if (parts[1] !== sourceId) continue;
    if (userId !== undefined && parts[0] !== userId) continue;
    trackCache.delete(key);
  }
}

export function getCachedMusicTrackForTest(
  sourceId: string,
  itemId: string,
  userId?: string,
): MusicTrack | undefined {
  return trackCache.get(trackCacheKey(userId, sourceId, itemId));
}

export function musicTrackCacheSizeForTest(): number {
  return trackCache.size();
}

function pruneTrackCacheToQueue(): void {
  const keep = new Set<string>();
  for (const entry of queue.getEntries()) {
    keep.add(trackCacheKey(entry.userId, entry.sourceId, entry.itemId));
  }
  for (const key of trackCache.keys()) {
    if (!keep.has(key)) trackCache.delete(key);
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

function toQueueItem(track: MusicTrack, sourceId: string, userId?: string): MusicQueueItem {
  const account = userId ?? resolveUserIdForSource(sourceId);
  const key = trackCacheKey(account, sourceId, track.Id);
  if (track.Id) trackCache.set(key, track);
  const quality = extractAudioQuality(track);
  const ticks =
    typeof track.RunTimeTicks === "number" && Number.isFinite(track.RunTimeTicks) && track.RunTimeTicks > 0
      ? track.RunTimeTicks
      : 0;
  const duration = ticks / TICKS_PER_SECOND;
  return {
    queueEntryId: nextQueueEntryId(sourceId, track.Id),
    sourceId,
    ...(account ? { userId: account } : {}),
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

function toQueueEntryFromInput(
  track: PlayableMusicTrack,
  sourceId: string,
  userId?: string,
): MusicQueueItem {
  if (isQueueItem(track)) {
    const resolvedSourceId = track.sourceId || sourceId;
    const resolvedUserId = track.userId ?? userId;
    return {
      ...track,
      sourceId: resolvedSourceId,
      ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      queueEntryId: track.queueEntryId || nextQueueEntryId(resolvedSourceId, track.itemId),
    };
  }
  return toQueueItem(track, sourceId, userId);
}

function convertTrackList(
  list: PlayableMusicTrack[],
  sourceId: string,
  userId?: string,
): MusicQueueItem[] {
  return list.map((track) => toQueueEntryFromInput(track, sourceId, userId));
}

function getFullTrack(entry: MusicQueueItem): MusicTrack {
  const cached = trackCache.get(
    trackCacheKey(entry.userId, entry.sourceId, entry.itemId),
  );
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

async function pauseEngineConfirmed(engine: AudioEngine): Promise<boolean> {
  let paused = false;
  try {
    paused = (await engine.pause()) === true;
  } catch {
    paused = false;
  }
  if (paused) return true;
  try {
    const state = await engine.getState();
    return state.status === "paused" || state.status === "idle";
  } catch {
    return false;
  }
}

async function pauseMusicForVideoFocus(): Promise<boolean> {
  const track = currentTrack();
  if (!track) return true;
  const status = playbackStatus();
  if (status === "paused" || status === "idle" || status === "error") return true;
  if (status === "loading") {
    // The load completion path commits paused state only after the engine confirms it.
    return true;
  }
  if (status !== "playing") return true;
  const paused = await pauseEngineConfirmed(getAudioEngine());
  if (!paused) return false;
  if (currentTrack()?.queueEntryId !== track.queueEntryId) return false;
  playbackStatus.set("paused");
  stopPolling();
  if (activePlaybackContext) {
    reportPlaybackProgress(activePlaybackContext, positionSeconds(), true, "Pause");
  }
  return true;
}

export async function notifyVideoPlaybackStarting(): Promise<AcquireVideoFocusResult> {
  const result = await focusCoordinator.acquireVideoFocus();
  if (result.pauseFailed) {
    logger.warn("library", "视频播放抢占前暂停音乐未确认", {
      code: "music.video_focus_pause_failed",
      context: { owner: result.owner },
    });
  }
  return result;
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
      setPlaybackError(makeMusicError("music.errorPlaybackFailed", state.error));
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
  const queueSnapshot = queue.createSnapshot();
  const result = queue.next("eof");
  if (result.action === "play" || result.action === "replay") {
    const loaded = await loadQueueEntry(result.entry, 0);
    if (loaded.keptPrevious) queue.restoreSnapshot(queueSnapshot);
    syncQueueSignals();
    return;
  }
  syncQueueSignals();
  await finishPlaybackWithoutNext();
}

async function finishPlaybackSession(clearQueue: boolean): Promise<void> {
  const token = ++finishSessionSeq;
  const generationCounter = ++loadGenerationCounter;
  if (activePlaybackContext) {
    reportPlaybackStopped(activePlaybackContext, positionSeconds());
    activePlaybackContext = null;
  }
  userPausedDuringLoad = false;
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
  if (
    token !== finishSessionSeq ||
    loadGenerationCounter !== generationCounter ||
    currentGenerationId !== 0
  ) {
    // A newer load or stop took over while the native stop was in flight.
    return;
  }
  currentTrack.set(null);
  playbackStatus.set("idle");
  positionSeconds.set(0);
  durationSeconds.set(0);
  audioQualityLabel.set("");
  setPlaybackError(null);
  nowPlayingOpen.set(false);
  if (clearQueue) queue.clear();
  syncQueueSignals();
  focusCoordinator.releaseMusicFocus();
  pruneTrackCacheToQueue();
}

async function finishPlaybackWithoutNext(): Promise<void> {
  await finishPlaybackSession(false);
}

// ---------------------------------------------------------------------------
// Playback core
// ---------------------------------------------------------------------------

interface QueueEntryLoadResult {
  ok: boolean;
  keptPrevious: boolean;
}

async function loadQueueEntry(
  entry: MusicQueueItem,
  startSeconds: number,
): Promise<QueueEntryLoadResult> {
  let resolved: ResolvedMusicSession | null;
  try {
    resolved = musicStoreDeps.resolveSession({
      sourceId: entry.sourceId,
      userId: entry.userId,
    });
  } catch (err) {
    resolved = null;
    setPlaybackError(makeMusicError("music.errorSessionUnavailable", err));
  }
  if (!resolved) {
    setPlaybackError(makeMusicError("music.errorSessionUnavailable"));
    return { ok: false, keptPrevious: true };
  }
  const session = resolved.session;
  const track = getFullTrack(entry);
  const nextGenerationId = loadGenerationCounter + 1;
  const playSessionId = `music-${Date.now()}-${nextGenerationId}`;
  let url: string;
  try {
    url = buildTrackStreamUrl(session, track, playSessionId);
  } catch (err) {
    setPlaybackError(makeMusicError("music.errorEngineLoad", err));
    return { ok: false, keptPrevious: true };
  }
  if (!url) {
    setPlaybackError(makeMusicError("music.errorEngineLoad"));
    return { ok: false, keptPrevious: true };
  }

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
  setPlaybackError(null);
  const start = Number.isFinite(startSeconds) && startSeconds > 0 ? startSeconds : 0;
  positionSeconds.set(start);
  durationSeconds.set(entry.durationSeconds > 0 ? entry.durationSeconds : 0);
  audioQualityLabel.set(entry.qualityLabel ?? "");
  lastProgressReportAt = Date.now();
  stopPolling();

  const lyricsGeneration = ++lyricsGenerationCounter;
  currentLyrics.set(emptyLyrics());
  lyricsLoading.set(true);

  if (!audioQualityLabel()) {
    const quality = extractAudioQuality(track);
    if (quality?.badgeLabel) audioQualityLabel.set(quality.badgeLabel);
  }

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
    if (generationId !== currentGenerationId) return { ok: false, keptPrevious: false };
  }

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
    loadResult = { ok: false, error: rawErrorText(err) };
  }
  if (generationId !== currentGenerationId) return { ok: false, keptPrevious: false };
  if (!loadResult.ok) {
    playbackStatus.set("error");
    setPlaybackError(makeMusicError("music.errorEngineLoad", loadResult.error));
    stopPolling();
    return { ok: false, keptPrevious: false };
  }

  const shouldStayPaused =
    userPausedDuringLoad || focusCoordinator.getOwner() === "video";
  if (shouldStayPaused) {
    let pauseConfirmed = false;
    try {
      pauseConfirmed = (await engine.pause()) === true;
    } catch {
      pauseConfirmed = false;
    }
    let readback: AudioEngineState | null = null;
    if (!pauseConfirmed) {
      try {
        readback = await engine.getState();
      } catch {
        readback = null;
      }
      pauseConfirmed = readback?.status === "paused" || readback?.status === "idle";
    }
    if (generationId !== currentGenerationId) return { ok: false, keptPrevious: false };
    if (pauseConfirmed) {
      playbackStatus.set("paused");
      stopPolling();
      if (activePlaybackContext === context) {
        reportPlaybackProgress(context, positionSeconds(), true, "Pause");
      }
      return { ok: true, keptPrevious: false };
    }
    if (readback?.status === "error") {
      playbackStatus.set("error");
      setPlaybackError(makeMusicError("music.errorPlaybackFailed", readback.error));
      stopPolling();
    } else {
      playbackStatus.set("playing");
      ensurePolling();
    }
    if (focusCoordinator.isMusicSuspended()) {
      focusCoordinator.notifyMusicPauseFailed();
    }
    return { ok: true, keptPrevious: false };
  }

  let played = false;
  try {
    played = await engine.play();
  } catch {
    played = false;
  }
  if (generationId !== currentGenerationId) return { ok: false, keptPrevious: false };
  if (!played) {
    playbackStatus.set("error");
    setPlaybackError(makeMusicError("music.errorEnginePlay"));
    stopPolling();
    return { ok: false, keptPrevious: false };
  }
  playbackStatus.set("playing");
  lastProgressReportAt = Date.now();
  reportPlaybackStart(context, start);
  ensurePolling();
  return { ok: true, keptPrevious: false };
}

async function applyNextResult(
  result: MusicQueueNextResult,
  queueSnapshot?: MusicQueueSnapshot,
): Promise<void> {
  if (result.action === "play" || result.action === "replay") {
    const loaded = await loadQueueEntry(result.entry, 0);
    if (loaded.keptPrevious && queueSnapshot) queue.restoreSnapshot(queueSnapshot);
    syncQueueSignals();
    return;
  }
  syncQueueSignals();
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

async function discoverMusicSource(
  server: EmbyServerConfig,
): Promise<{ entry: MusicServerEntry | null; state: MusicDiscoverySourceState }> {
  try {
    const resolved = musicStoreDeps.resolveSession({
      sourceId: server.id,
      userId: server.userId,
    });
    if (!resolved) {
      return {
        entry: null,
        state: {
          sourceId: server.id,
          name: server.name,
          userId: server.userId,
          status: "failed",
          error: makeMusicError("music.errorSessionUnavailable"),
        },
      };
    }
    const views = (await musicStoreDeps.fetchMusicViews(resolved.session)).filter(
      isMusicLibraryView,
    );
    if (views.length === 0) {
      return {
        entry: null,
        state: {
          sourceId: server.id,
          name: server.name,
          userId: server.userId,
          status: "empty",
        },
      };
    }
    return {
      entry: {
        id: server.id,
        name: server.name,
        kind: resolveServerKind(server),
        userId: server.userId,
        server,
        views,
      },
      state: {
        sourceId: server.id,
        name: server.name,
        userId: server.userId,
        status: "success",
      },
    };
  } catch (err) {
    return {
      entry: null,
      state: {
        sourceId: server.id,
        name: server.name,
        userId: server.userId,
        status: "failed",
        error: makeMusicError("music.errorRequestFailed", err),
      },
    };
  }
}

async function runMusicDiscovery(forcedServerId?: string): Promise<MusicServerEntry[]> {
  musicDiscoveryLoading.set(true);
  try {
    const seq = ++discoveryRequestSeq;
    const servers = musicStoreDeps.listServers();
    const results = await Promise.all(servers.map(discoverMusicSource));
    if (seq !== discoveryRequestSeq) return musicServers();

    const states: Record<string, MusicDiscoverySourceState> = {};
    for (const result of results) states[result.state.sourceId] = result.state;
    musicDiscoveryStates.set(states);

    const previousEntries = musicServers();
    const serverIds = new Set(servers.map((server) => server.id));
    for (const old of previousEntries) {
      if (!serverIds.has(old.id)) {
        evictMusicSourceCache(old.id);
        continue;
      }
      const server = servers.find((candidate) => candidate.id === old.id);
      if (server && server.userId !== old.userId) {
        evictMusicSourceCache(old.id, old.userId);
      }
    }

    const entries = results
      .map((result) => result.entry)
      .filter((entry): entry is MusicServerEntry => entry !== null);
    const previousSelectedId = selectedMusicServerId();
    const previousSelectedUserId = previousEntries.find(
      (entry) => entry.id === previousSelectedId,
    )?.userId;
    musicServers.set(entries);

    if (entries.length === 0) {
      invalidateBrowseForSourceSwitch();
      selectedMusicServerId.set("");
      selectedMusicViewId.set("");
      setLoadingFlag("browse", false);
      return entries;
    }

    let next = forcedServerId
      ? entries.find((entry) => entry.id === forcedServerId)
      : undefined;
    if (!next) next = entries.find((entry) => entry.id === previousSelectedId);
    if (!next) {
      const activeId = musicStoreDeps.activeServerId();
      next = entries.find((entry) => entry.id === activeId) ?? entries[0];
    }
    const changed = next.id !== previousSelectedId || next.userId !== previousSelectedUserId;
    if (changed) invalidateBrowseForSourceSwitch();
    selectedMusicServerId.set(next.id);
    if (!next.views.some((view) => view.Id === selectedMusicViewId())) {
      selectedMusicViewId.set(next.views[0]?.Id ?? "");
    }

    await refreshMusicBrowse();
    return musicServers();
  } finally {
    musicDiscoveryLoading.set(false);
  }
}

export async function refreshMusicDiscovery(): Promise<MusicServerEntry[]> {
  return runMusicDiscovery();
}

export async function refreshMusicDiscoveryAndSync(
  serverId: string | null,
): Promise<MusicServerEntry[]> {
  return runMusicDiscovery(serverId ?? undefined);
}

export async function retryMusicDiscoveryForSource(sourceId: string): Promise<void> {
  const server = musicStoreDeps.listServers().find((candidate) => candidate.id === sourceId);
  if (!server) return;
  const result = await discoverMusicSource(server);
  musicDiscoveryStates.update((map) => ({ ...map, [sourceId]: result.state }));
  const entries = musicServers();
  const existingIndex = entries.findIndex((entry) => entry.id === sourceId);
  if (result.entry) {
    const nextEntries = existingIndex >= 0
      ? entries.map((entry, index) => (index === existingIndex ? result.entry! : entry))
      : [...entries, result.entry];
    musicServers.set(nextEntries);
    if (!selectedMusicServerId()) {
      selectedMusicServerId.set(result.entry.id);
      selectedMusicViewId.set(result.entry.views[0]?.Id ?? "");
      await refreshMusicBrowse();
    }
    return;
  }
  if (existingIndex >= 0) {
    const wasSelected = selectedMusicServerId() === sourceId;
    musicServers.set(entries.filter((entry) => entry.id !== sourceId));
    if (wasSelected) {
      const replacement = musicServers()[0] ?? null;
      invalidateBrowseForSourceSwitch();
      if (replacement) {
        selectedMusicServerId.set(replacement.id);
        selectedMusicViewId.set(replacement.views[0]?.Id ?? "");
        await refreshMusicBrowse();
      } else {
        selectedMusicServerId.set("");
        selectedMusicViewId.set("");
      }
    }
  }
}

interface MusicBrowsePage {
  rawCount: number;
  albums: MusicAlbum[];
  artists: MusicArtist[];
  tracks: MusicTrack[];
  playlists: MusicPlaylist[];
  favoriteTracks: MusicTrack[];
}

async function fetchBrowsePage(
  session: MediaSessionAuth,
  query: Pick<MusicBrowseSnapshot, "sourceId" | "userId" | "viewId" | "tab" | "sortBy" | "searchTerm">,
  startIndex: number,
): Promise<MusicBrowsePage> {
  const base = {
    parentId: query.viewId || undefined,
    sortBy: query.sortBy,
    searchTerm: query.searchTerm || undefined,
    limit: MUSIC_BROWSE_PAGE_SIZE,
    startIndex,
  };
  if (query.tab === "albums") {
    const list = await musicStoreDeps.fetchMusicAlbums(session, base);
    return { rawCount: list.length, albums: list, artists: [], tracks: [], playlists: [], favoriteTracks: [] };
  }
  if (query.tab === "artists") {
    const list = await musicStoreDeps.fetchMusicArtists(session, {
      parentId: query.viewId || undefined,
      searchTerm: query.searchTerm || undefined,
      limit: MUSIC_BROWSE_PAGE_SIZE,
      startIndex,
    });
    return { rawCount: list.length, albums: [], artists: list, tracks: [], playlists: [], favoriteTracks: [] };
  }
  if (query.tab === "tracks") {
    const list = await musicStoreDeps.fetchMusicTracks(session, base);
    rememberTracks(query.sourceId, list, query.userId);
    return { rawCount: list.length, albums: [], artists: [], tracks: list, playlists: [], favoriteTracks: [] };
  }
  if (query.tab === "playlists") {
    const page: MusicPlaylistPage = await musicStoreDeps.fetchMusicPlaylistsPage(session, {
      parentId: query.viewId || undefined,
      limit: MUSIC_BROWSE_PAGE_SIZE,
      startIndex,
    });
    return {
      rawCount: page.rawCount,
      albums: [],
      artists: [],
      tracks: [],
      playlists: page.items,
      favoriteTracks: [],
    };
  }
  const list = await musicStoreDeps.fetchMusicTracks(session, {
    ...base,
    favoritesOnly: true,
  });
  rememberTracks(query.sourceId, list, query.userId);
  return { rawCount: list.length, albums: [], artists: [], tracks: [], playlists: [], favoriteTracks: list };
}

function mergeById<T extends { Id?: string }>(existing: T[], incoming: T[]): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const item of [...existing, ...incoming]) {
    const id = item.Id;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    merged.push(item);
  }
  return merged;
}

function applyBrowsePage(
  query: Pick<
    MusicBrowseSnapshot,
    "sourceId" | "userId" | "viewId" | "tab" | "sortBy" | "searchTerm" | "accountGeneration"
  >,
  page: MusicBrowsePage,
  append: boolean,
): void {
  const key = browseKey(query);
  const previousStart = append ? (musicBrowseSnapshot()?.nextStartIndex ?? 0) : 0;
  if (query.tab === "albums") {
    albums.set(append ? mergeById(albums(), page.albums) : page.albums);
  } else if (query.tab === "artists") {
    artists.set(append ? mergeById(artists(), page.artists) : page.artists);
  } else if (query.tab === "tracks") {
    tracks.set(append ? mergeById(tracks(), page.tracks) : page.tracks);
  } else if (query.tab === "playlists") {
    playlists.set(append ? mergeById(playlists(), page.playlists) : page.playlists);
    playlistsLoadedForSource = query.searchTerm ? null : query.sourceId;
  } else {
    favoriteTracks.set(append ? mergeById(favoriteTracks(), page.favoriteTracks) : page.favoriteTracks);
  }
  musicBrowseSnapshot.set({
    ...query,
    key,
    nextStartIndex: previousStart + page.rawCount,
    hasMore: page.rawCount >= MUSIC_BROWSE_PAGE_SIZE,
  });
  musicBrowseStale.set(false);
  musicBrowseMoreError.set(null);
}

function browseQueryMatchesCurrent(snapshot: MusicBrowseSnapshot): boolean {
  return (
    selectedMusicServerId() === snapshot.sourceId &&
    selectedMusicViewId() === snapshot.viewId &&
    musicSubTab() === snapshot.tab &&
    musicSortBy() === snapshot.sortBy &&
    musicFilterQuery().trim() === snapshot.searchTerm
  );
}

export async function refreshMusicBrowse(): Promise<void> {
  const seq = ++browseRequestSeq;
  ++browseMoreRequestSeq;
  musicBrowseLoadingMore.set(false);
  musicBrowseMoreError.set(null);
  const entry =
    musicServers().find((candidate) => candidate.id === selectedMusicServerId()) ??
    musicServers()[0] ??
    null;
  if (!entry) {
    musicBrowseSnapshot.set(null);
    albums.set([]);
    artists.set([]);
    tracks.set([]);
    playlists.set([]);
    favoriteTracks.set([]);
    setLoadingFlag("browse", false);
    return;
  }
  if (selectedMusicServerId() !== entry.id) {
    invalidateBrowseForSourceSwitch();
    selectedMusicServerId.set(entry.id);
  }
  let viewId = selectedMusicViewId();
  if (!entry.views.some((view) => view.Id === viewId)) {
    viewId = entry.views[0]?.Id ?? "";
    selectedMusicViewId.set(viewId);
  }

  const resolved = musicStoreDeps.resolveSession({ sourceId: entry.id, userId: entry.userId });
  if (!resolved) {
    clearMusicBrowseLists();
    setLoadingFlag("browse", false);
    musicBrowseError.set(makeMusicError("music.errorSessionUnavailable"));
    return;
  }
  const session = resolved.session;
  const tab = musicSubTab();
  const sortBy = musicSortBy();
  const term = musicFilterQuery().trim();
  const query = {
    sourceId: entry.id,
    userId: entry.userId || session.userId,
    viewId,
    tab,
    sortBy,
    searchTerm: term,
    accountGeneration: resolved.accountGeneration ?? 0,
  };
  const key = browseKey(query);
  if (musicBrowseSnapshot()?.key !== key) {
    albums.set([]);
    artists.set([]);
    tracks.set([]);
    playlists.set([]);
    favoriteTracks.set([]);
    musicBrowseSnapshot.set(null);
    musicBrowseStale.set(false);
  }

  setLoadingFlag("browse", true);
  musicBrowseError.set(null);
  try {
    const page = await fetchBrowsePage(session, query, 0);
    if (seq !== browseRequestSeq) return;
    applyBrowsePage(query, page, false);
    setLoadingFlag("browse", false);
  } catch (err) {
    if (seq !== browseRequestSeq) return;
    musicBrowseSnapshot.set(null);
    musicBrowseError.set(makeMusicError("music.errorRequestFailed", err));
    setLoadingFlag("browse", false);
  }
}

export async function loadMoreMusicBrowse(): Promise<boolean> {
  const snapshot = musicBrowseSnapshot();
  if (
    !snapshot ||
    !snapshot.hasMore ||
    browseLoadingFlag ||
    musicBrowseLoadingMore() ||
    !browseQueryMatchesCurrent(snapshot)
  ) {
    return false;
  }
  const entry = musicServers().find((candidate) => candidate.id === snapshot.sourceId);
  if (!entry) return false;
  const resolved = musicStoreDeps.resolveSession({ sourceId: entry.id, userId: entry.userId });
  if (!resolved) {
    musicBrowseMoreError.set(makeMusicError("music.errorSessionUnavailable"));
    return false;
  }
  const seq = ++browseMoreRequestSeq;
  musicBrowseLoadingMore.set(true);
  musicBrowseMoreError.set(null);
  try {
    const page = await fetchBrowsePage(resolved.session, snapshot, snapshot.nextStartIndex);
    if (seq !== browseMoreRequestSeq || musicBrowseSnapshot()?.key !== snapshot.key) {
      return false;
    }
    applyBrowsePage(snapshot, page, true);
    return true;
  } catch (err) {
    if (seq !== browseMoreRequestSeq) return false;
    musicBrowseMoreError.set(makeMusicError("music.errorRequestFailed", err));
    return false;
  } finally {
    if (seq === browseMoreRequestSeq) musicBrowseLoadingMore.set(false);
  }
}

export async function loadAllMusicBrowseTracks(): Promise<MusicTrack[]> {
  const snapshot = musicBrowseSnapshot();
  if (
    !snapshot ||
    (snapshot.tab !== "tracks" && snapshot.tab !== "favorites") ||
    !browseQueryMatchesCurrent(snapshot)
  ) {
    return [];
  }
  const entry = musicServers().find((candidate) => candidate.id === snapshot.sourceId);
  if (!entry) return [];
  let resolved = musicStoreDeps.resolveSession({ sourceId: entry.id, userId: entry.userId });
  if (!resolved) return [];
  const collected: MusicTrack[] = [];
  const seen = new Set<string>();
  const existing = snapshot.tab === "tracks" ? tracks() : favoriteTracks();
  for (const track of existing) {
    if (track.Id && seen.has(track.Id)) continue;
    if (track.Id) seen.add(track.Id);
    collected.push(track);
  }
  if (!snapshot.hasMore) return collected;
  let startIndex = snapshot.nextStartIndex;
  while (true) {
    const session = resolved.session;
    const page = await fetchBrowsePage(session, snapshot, startIndex);
    if (musicBrowseSnapshot()?.key !== snapshot.key) return [];
    const list = snapshot.tab === "tracks" ? page.tracks : page.favoriteTracks;
    for (const track of list) {
      if (track.Id && seen.has(track.Id)) continue;
      if (track.Id) seen.add(track.Id);
      collected.push(track);
    }
    startIndex += page.rawCount;
    if (page.rawCount === 0 || page.rawCount < MUSIC_BROWSE_PAGE_SIZE) break;
    resolved = musicStoreDeps.resolveSession({ sourceId: entry.id, userId: entry.userId });
    if (!resolved) break;
  }
  rememberTracks(snapshot.sourceId, collected, snapshot.userId);
  return collected;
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
  } catch {
    // Kept out of global browse/detail errors; picker state owns its own error.
  }
}

export function syncMusicToActiveServer(serverId?: string): void {
  closeMusicDetail();
  const targetId = serverId || musicStoreDeps.activeServerId() || "";
  if (!targetId) return;
  const entry = musicServers().find((candidate) => candidate.id === targetId);
  if (!entry) return;
  const selected = selectedMusicServer();
  const changed = selectedMusicServerId() !== entry.id || selected?.userId !== entry.userId;
  if (changed) {
    invalidateBrowseForSourceSwitch();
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
  const selected = selectedMusicServer();
  const changed = selectedMusicServerId() !== entry.id || selected?.userId !== entry.userId;
  if (changed) invalidateBrowseForSourceSwitch();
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

function resolveDetailUserId(sourceId: string, userId?: string): string | undefined {
  if (userId) return userId;
  return musicServers().find((entry) => entry.id === sourceId)?.userId;
}

export async function openAlbumDetail(
  album: MusicAlbum,
  sourceId?: string,
  userId?: string,
): Promise<void> {
  const seq = ++detailRequestSeq;
  const serverId = resolveDetailSourceId(sourceId);
  const accountUserId = resolveDetailUserId(serverId, userId);
  activeMusicDetail.set({
    kind: "album",
    album,
    tracks: [],
    sourceId: serverId,
    ...(accountUserId ? { userId: accountUserId } : {}),
  });
  const resolved = serverId
    ? musicStoreDeps.resolveSession({ sourceId: serverId, userId: accountUserId })
    : null;
  if (!resolved) {
    musicDetailError.set(makeMusicError("music.errorSessionUnavailable"));
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicDetailError.set(null);
  const origin = {
    sourceId: serverId,
    userId: resolved.session.userId,
    accountGeneration: resolved.accountGeneration ?? 0,
  };
  try {
    const raw = await musicStoreDeps.fetchAlbumTracks(resolved.session, album.Id);
    if (seq !== detailRequestSeq) return;
    const list = sortAlbumTracks(raw);
    rememberTracks(serverId, list, origin.userId);
    activeMusicDetail.set({ kind: "album", album, tracks: list, ...origin });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicDetailError.set(makeMusicError("music.errorRequestFailed", err));
    setLoadingFlag("detail", false);
  }
}

export async function openArtistDetail(
  artist: MusicArtist,
  sourceId?: string,
  userId?: string,
): Promise<void> {
  const seq = ++detailRequestSeq;
  const serverId = resolveDetailSourceId(sourceId);
  const accountUserId = resolveDetailUserId(serverId, userId);
  activeMusicDetail.set({
    kind: "artist",
    artist,
    albums: [],
    topTracks: [],
    sourceId: serverId,
    ...(accountUserId ? { userId: accountUserId } : {}),
  });
  const resolved = serverId
    ? musicStoreDeps.resolveSession({ sourceId: serverId, userId: accountUserId })
    : null;
  if (!resolved) {
    musicDetailError.set(makeMusicError("music.errorSessionUnavailable"));
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicDetailError.set(null);
  const origin = {
    sourceId: serverId,
    userId: resolved.session.userId,
    accountGeneration: resolved.accountGeneration ?? 0,
  };
  try {
    const [artistAlbums, topTracks] = await Promise.all([
      musicStoreDeps.fetchMusicAlbums(resolved.session, { artistId: artist.Id }),
      musicStoreDeps.fetchArtistTopTracks(resolved.session, artist.Id),
    ]);
    if (seq !== detailRequestSeq) return;
    rememberTracks(serverId, topTracks, origin.userId);
    activeMusicDetail.set({ kind: "artist", artist, albums: artistAlbums, topTracks, ...origin });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicDetailError.set(makeMusicError("music.errorRequestFailed", err));
    setLoadingFlag("detail", false);
  }
}

export async function openPlaylistDetail(
  playlist: MusicPlaylist,
  sourceId?: string,
  userId?: string,
): Promise<void> {
  const seq = ++detailRequestSeq;
  const serverId = resolveDetailSourceId(sourceId);
  const accountUserId = resolveDetailUserId(serverId, userId);
  activeMusicDetail.set({
    kind: "playlist",
    playlist,
    tracks: [],
    sourceId: serverId,
    ...(accountUserId ? { userId: accountUserId } : {}),
  });
  const resolved = serverId
    ? musicStoreDeps.resolveSession({ sourceId: serverId, userId: accountUserId })
    : null;
  if (!resolved) {
    musicDetailError.set(makeMusicError("music.errorSessionUnavailable"));
    setLoadingFlag("detail", false);
    return;
  }
  setLoadingFlag("detail", true);
  musicDetailError.set(null);
  const origin = {
    sourceId: serverId,
    userId: resolved.session.userId,
    accountGeneration: resolved.accountGeneration ?? 0,
  };
  try {
    const list = await musicStoreDeps.fetchPlaylistTracks(resolved.session, playlist.Id);
    if (seq !== detailRequestSeq) return;
    rememberTracks(serverId, list, origin.userId);
    activeMusicDetail.set({ kind: "playlist", playlist, tracks: list, ...origin });
    setLoadingFlag("detail", false);
  } catch (err) {
    if (seq !== detailRequestSeq) return;
    musicDetailError.set(makeMusicError("music.errorRequestFailed", err));
    setLoadingFlag("detail", false);
  }
}

export function closeMusicDetail(): void {
  ++detailRequestSeq;
  activeMusicDetail.set(null);
  musicDetailError.set(null);
  setLoadingFlag("detail", false);
}

// ---------------------------------------------------------------------------
// Queue & playback actions
// ---------------------------------------------------------------------------

export async function playAlbumAt(
  list: PlayableMusicTrack[],
  startIndex = 0,
  sourceId = "",
  userId?: string,
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const account = userId ?? resolveUserIdForSource(targetSourceId);
  const queueSnapshot = queue.createSnapshot();
  const items = convertTrackList(list, targetSourceId, account);
  queue.setContextQueue(items, startIndex);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) {
    await finishPlaybackWithoutNext();
    return;
  }
  const loaded = await loadQueueEntry(entry, 0);
  if (loaded.keptPrevious) {
    queue.restoreSnapshot(queueSnapshot);
    syncQueueSignals();
  }
}

export async function playPlaylistAt(
  list: PlayableMusicTrack[],
  startIndex = 0,
  sourceId = "",
  userId?: string,
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const account = userId ?? resolveUserIdForSource(targetSourceId);
  const queueSnapshot = queue.createSnapshot();
  const items = convertTrackList(list, targetSourceId, account);
  queue.setContextQueue(items, startIndex);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) {
    await finishPlaybackWithoutNext();
    return;
  }
  const loaded = await loadQueueEntry(entry, 0);
  if (loaded.keptPrevious) {
    queue.restoreSnapshot(queueSnapshot);
    syncQueueSignals();
  }
}

export async function playSingleTrack(
  track: PlayableMusicTrack,
  sourceId = "",
  userId?: string,
): Promise<void> {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const account = userId ?? resolveUserIdForSource(targetSourceId);
  const queueSnapshot = queue.createSnapshot();
  const item = toQueueEntryFromInput(track, targetSourceId, account);
  queue.playSingle(item);
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (!entry) return;
  const loaded = await loadQueueEntry(entry, 0);
  if (loaded.keptPrevious) {
    queue.restoreSnapshot(queueSnapshot);
    syncQueueSignals();
  }
}

export function playNextTrack(
  track: PlayableMusicTrack,
  sourceId = "",
  userId?: string,
): MusicQueueItem {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const account = userId ?? resolveUserIdForSource(targetSourceId);
  const entry = queue.playNext(toQueueEntryFromInput(track, targetSourceId, account));
  syncQueueSignals();
  return entry;
}

export function appendTrackToQueue(
  track: PlayableMusicTrack,
  sourceId = "",
  userId?: string,
): MusicQueueItem {
  const targetSourceId = resolveDefaultSourceId(sourceId);
  const account = userId ?? resolveUserIdForSource(targetSourceId);
  const entry = queue.appendToQueue(toQueueEntryFromInput(track, targetSourceId, account));
  syncQueueSignals();
  return entry;
}

export async function removeQueueEntry(queueEntryId: string): Promise<boolean> {
  const wasCurrent = queue.getCurrent()?.queueEntryId === queueEntryId;
  const beforeGeneration = queue.getGenerationId();
  const queueSnapshot = queue.createSnapshot();
  const removed = queue.removeEntry(queueEntryId);
  if (!removed) return false;
  syncQueueSignals();
  if (!wasCurrent) return true;
  const entry = queue.getCurrent();
  if (entry && queue.getGenerationId() !== beforeGeneration) {
    const loaded = await loadQueueEntry(entry, 0);
    if (loaded.keptPrevious) {
      queue.restoreSnapshot(queueSnapshot);
      syncQueueSignals();
    }
  } else if (!entry) {
    await finishPlaybackWithoutNext();
  }
  return true;
}

export async function jumpToQueueEntry(queueEntryId: string): Promise<boolean> {
  const queueSnapshot = queue.createSnapshot();
  if (!queue.jumpToEntry(queueEntryId)) return false;
  syncQueueSignals();
  const entry = queue.getCurrent();
  if (entry) {
    const loaded = await loadQueueEntry(entry, 0);
    if (loaded.keptPrevious) {
      queue.restoreSnapshot(queueSnapshot);
      syncQueueSignals();
    }
  }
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
    const paused = await pauseEngineConfirmed(engine);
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
  const queueSnapshot = queue.createSnapshot();
  const result = queue.next("manual");
  await applyNextResult(result, queueSnapshot);
}

export async function skipPrevious(): Promise<void> {
  const current = queue.getCurrent();
  if (!current) return;
  const queueSnapshot = queue.createSnapshot();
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
      const loaded = await loadQueueEntry(result.entry, 0);
      if (loaded.keptPrevious) {
        queue.restoreSnapshot(queueSnapshot);
        syncQueueSignals();
      }
    }
    return;
  }
  if (result.action === "play") {
    syncQueueSignals();
    const loaded = await loadQueueEntry(result.entry, 0);
    if (loaded.keptPrevious) {
      queue.restoreSnapshot(queueSnapshot);
      syncQueueSignals();
    }
    return;
  }
  syncQueueSignals();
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
  await finishPlaybackSession(true);
}

export async function retryCurrentTrack(): Promise<boolean> {
  const track = currentTrack();
  if (!track) return false;
  return (await loadQueueEntry(track, positionSeconds())).ok;
}

export async function toggleTrackFavorite(
  track: MusicTrack,
  sourceId: string,
  userId?: string,
): Promise<boolean> {
  if (!track?.Id) return false;
  let resolved: ResolvedMusicSession | null;
  try {
    resolved = musicStoreDeps.resolveSession({ sourceId, userId });
  } catch {
    resolved = null;
  }
  if (!resolved) return false;
  const origin = {
    sourceId,
    userId: userId ?? resolved.session.userId,
    accountGeneration: resolved.accountGeneration ?? 0,
    browseKey: musicBrowseSnapshot()?.key ?? null,
  };
  const nextFavorite = track.UserData?.IsFavorite !== true;
  try {
    await musicStoreDeps.setItemFavorite(resolved.session, track.Id, nextFavorite);
  } catch {
    return false;
  }
  let stillAlive = false;
  try {
    const current = musicStoreDeps.resolveSession({
      sourceId: origin.sourceId,
      userId: origin.userId,
    });
    stillAlive =
      current !== null &&
      (current.accountGeneration ?? 0) === origin.accountGeneration;
  } catch {
    stillAlive = false;
  }
  if (!stillAlive) {
    musicBrowseStale.set(true);
    return true;
  }
  applyFavoriteState(track.Id, nextFavorite, track, origin);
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
      UserData: { ...item.UserData, IsFavorite: favorite },
    };
  });
  return changed ? patched : list;
}

interface FavoriteWriteOrigin {
  sourceId: string;
  userId: string;
  accountGeneration: number;
  browseKey: string | null;
}

function applyFavoriteState(
  itemId: string,
  favorite: boolean,
  track: MusicTrack,
  origin: FavoriteWriteOrigin,
): void {
  const snapshot = musicBrowseSnapshot();
  const browseMatches =
    snapshot !== null &&
    snapshot.sourceId === origin.sourceId &&
    snapshot.userId === origin.userId &&
    snapshot.accountGeneration === origin.accountGeneration &&
    (origin.browseKey === null || snapshot.key === origin.browseKey);
  if (browseMatches) {
    tracks.update((list) => patchTracksFavorite(list, itemId, favorite));
    favoriteTracks.update((list) => {
      const patched = patchTracksFavorite(list, itemId, favorite);
      if (!favorite) return patched.filter((item) => item.Id !== itemId);
      if (patched.some((item) => item.Id === itemId)) return patched;
      if (snapshot.tab !== "favorites") return list;
      const favored: MusicTrack = {
        ...track,
        UserData: { ...track.UserData, IsFavorite: true },
      };
      return [favored, ...list];
    });
  } else {
    musicBrowseStale.set(true);
  }
  const detail = activeMusicDetail();
  if (!detail) return;
  if (
    detail.sourceId !== origin.sourceId ||
    (detail.userId && detail.userId !== origin.userId) ||
    (detail.accountGeneration ?? 0) !== origin.accountGeneration
  ) {
    return;
  }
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

function sessionUnavailableMutationResult(readOnly = false): MusicPlaylistMutationResult {
  const info = makeMusicError("music.errorSessionUnavailable");
  return {
    ok: false,
    readOnly,
    error: localizeMusicError(info) ?? undefined,
    errorInfo: info,
  };
}

function playlistErrorResult(serverId: string, err: unknown): MusicPlaylistMutationResult {
  if (isPlaylistPermissionError(err)) {
    markServerPlaylistReadOnly(serverId);
    return { ok: false, readOnly: true };
  }
  const info = makeMusicError("music.errorRequestFailed", err);
  return {
    ok: false,
    readOnly: playlistReadOnlyByServer()[serverId] === true,
    error: localizeMusicError(info) ?? undefined,
    errorInfo: info,
  };
}

function resolveSessionForAction(
  serverId: string,
  userId?: string,
): ResolvedMusicSession | null {
  if (!serverId) return null;
  try {
    return musicStoreDeps.resolveSession({ sourceId: serverId, userId });
  } catch {
    return null;
  }
}

export async function createPlaylistAction(
  name: string,
  initialItemIds: string[] = [],
  sourceId?: string,
  userId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = resolveSessionForAction(serverId, userId);
  if (!resolved) {
    return sessionUnavailableMutationResult(false);
  }
  try {
    const created = await musicStoreDeps.createMusicPlaylist(
      resolved.session,
      name,
      initialItemIds,
    );
    if (created?.Id) {
      const snapshot = musicBrowseSnapshot();
      if (
        snapshot &&
        snapshot.sourceId === serverId &&
        snapshot.userId === resolved.session.userId &&
        snapshot.tab === "playlists"
      ) {
        playlists.update((list) =>
          list.some((playlist) => playlist.Id === created.Id) ? list : [...list, created],
        );
      }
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
  userId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = resolveSessionForAction(serverId, userId);
  if (!resolved) {
    return sessionUnavailableMutationResult(false);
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
  userId?: string,
): Promise<MusicPlaylistMutationResult> {
  const serverId = resolvePlaylistServerId(sourceId);
  if (playlistReadOnlyByServer()[serverId]) {
    return { ok: false, readOnly: true };
  }
  const resolved = resolveSessionForAction(serverId, userId);
  if (!resolved) {
    return sessionUnavailableMutationResult(false);
  }
  try {
    await musicStoreDeps.removeTracksFromPlaylist(resolved.session, playlistId, [entryId]);
    const detail = activeMusicDetail();
    if (
      detail &&
      detail.kind === "playlist" &&
      detail.sourceId === serverId &&
      detail.playlist.Id === playlistId
    ) {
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
// Playlist picker (independent dialog state shared by MusicScreen and mini-dock)
// ---------------------------------------------------------------------------

export type MusicPlaylistPickerSource = MusicSourceRef | string | null | undefined;
export type MusicPlaylistPickerTarget =
  | PlayableMusicTrack
  | PlayableMusicTrack[]
  | null
  | undefined;

function pickerItemIds(target: MusicPlaylistPickerTarget): string[] {
  const list = Array.isArray(target) ? target : target ? [target] : [];
  return list
    .map((track) => (isQueueItem(track) ? track.itemId : track.Id))
    .filter((id): id is string => Boolean(id));
}

async function loadMusicPlaylistPickerPlaylists(
  sourceId: string,
  userId: string | undefined,
  seq: number,
): Promise<void> {
  const resolved = resolveSessionForAction(sourceId, userId);
  if (!resolved) {
    if (seq !== pickerRequestSeq) return;
    musicPlaylistPicker.update((state) => ({
      ...state,
      loading: false,
      error: makeMusicError("music.errorSessionUnavailable"),
    }));
    return;
  }
  const accountGeneration = resolved.accountGeneration ?? 0;
  if (seq === pickerRequestSeq) {
    musicPlaylistPicker.update((state) => ({
      ...state,
      userId: state.userId ?? resolved.session.userId,
      accountGeneration,
      loading: true,
      error: null,
    }));
  }
  try {
    const list = await musicStoreDeps.fetchMusicPlaylists(resolved.session);
    if (seq !== pickerRequestSeq) return;
    musicPlaylistPicker.update((state) => ({
      ...state,
      playlists: list,
      loading: false,
      error: null,
    }));
  } catch (err) {
    if (seq !== pickerRequestSeq) return;
    musicPlaylistPicker.update((state) => ({
      ...state,
      loading: false,
      error: makeMusicError("music.playlistLoadFailed", err),
    }));
  }
}

export async function openMusicPlaylistPicker(
  sourceRef: MusicPlaylistPickerSource,
  target: MusicPlaylistPickerTarget = null,
): Promise<void> {
  const ref: MusicSourceRef =
    typeof sourceRef === "string"
      ? { sourceId: sourceRef }
      : sourceRef && sourceRef.sourceId
        ? sourceRef
        : (() => {
            const selected = selectedMusicServer();
            if (selected) return { sourceId: selected.id, userId: selected.userId };
            const first = Array.isArray(target) ? target[0] : target;
            const sourceId = first
              ? isQueueItem(first)
                ? first.sourceId
                : ""
              : "";
            return { sourceId: sourceId || resolveDefaultSourceId() };
          })();
  if (!ref.sourceId) return;
  const userId = ref.userId ?? resolveUserIdForSource(ref.sourceId);
  const seq = ++pickerRequestSeq;
  musicPlaylistPicker.set({
    open: true,
    sourceId: ref.sourceId,
    ...(userId ? { userId } : {}),
    ...(ref.accountGeneration !== undefined
      ? { accountGeneration: ref.accountGeneration }
      : {}),
    itemIds: pickerItemIds(target),
    playlists: [],
    loading: true,
    submitting: false,
    error: null,
    readOnly: playlistReadOnlyByServer()[ref.sourceId] === true,
  });
  await loadMusicPlaylistPickerPlaylists(ref.sourceId, userId, seq);
}

export async function retryMusicPlaylistPicker(): Promise<void> {
  const state = musicPlaylistPicker();
  if (!state.open || !state.sourceId) return;
  const seq = ++pickerRequestSeq;
  musicPlaylistPicker.update((current) => ({ ...current, loading: true, error: null }));
  await loadMusicPlaylistPickerPlaylists(state.sourceId, state.userId, seq);
}

export function closeMusicPlaylistPicker(): void {
  ++pickerRequestSeq;
  musicPlaylistPicker.update((state) => ({
    ...state,
    open: false,
    loading: false,
    submitting: false,
    error: null,
  }));
}

export async function submitAddToMusicPlaylist(
  playlistId: string,
): Promise<MusicPlaylistMutationResult> {
  const state = musicPlaylistPicker();
  if (!state.open || state.loading || state.submitting || state.itemIds.length === 0) {
    return { ok: false, readOnly: state.readOnly };
  }
  musicPlaylistPicker.update((current) => ({
    ...current,
    submitting: true,
    error: null,
  }));
  const result = await addTrackToPlaylistAction(
    playlistId,
    state.itemIds,
    state.sourceId,
    state.userId,
  );
  if (result.ok || result.readOnly) {
    closeMusicPlaylistPicker();
    return result;
  }
  const info = result.errorInfo ?? makeMusicError("music.errorRequestFailed");
  musicPlaylistPicker.update((current) => ({
    ...current,
    submitting: false,
    error: info,
    readOnly: result.readOnly,
  }));
  return result;
}

export async function submitCreateMusicPlaylist(
  name: string,
): Promise<MusicPlaylistMutationResult> {
  const state = musicPlaylistPicker();
  const trimmed = name.trim();
  if (!state.open || state.loading || state.submitting || !trimmed) {
    return { ok: false, readOnly: state.readOnly };
  }
  musicPlaylistPicker.update((current) => ({
    ...current,
    submitting: true,
    error: null,
  }));
  const result = await createPlaylistAction(
    trimmed,
    state.itemIds,
    state.sourceId,
    state.userId,
  );
  if (result.ok || result.readOnly) {
    closeMusicPlaylistPicker();
    return result;
  }
  const info = result.errorInfo ?? makeMusicError("music.errorRequestFailed");
  musicPlaylistPicker.update((current) => ({
    ...current,
    submitting: false,
    error: info,
    readOnly: result.readOnly,
  }));
  return result;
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
  trackCache.clear();
  ++browseMoreRequestSeq;
  ++pickerRequestSeq;
  finishSessionSeq = 0;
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
  musicBrowseError.set(null);
  musicDetailError.set(null);
  musicBrowseSnapshot.set(null);
  musicBrowseLoadingMore.set(false);
  musicBrowseMoreError.set(null);
  musicBrowseStale.set(false);
  musicDiscoveryStates.set({});
  musicDiscoveryLoading.set(false);
  musicPlaylistPicker.set({
    open: false,
    sourceId: "",
    itemIds: [],
    playlists: [],
    loading: false,
    submitting: false,
    error: null,
    readOnly: false,
  });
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
  playbackErrorInfo.set(null);
  nowPlayingOpen.set(false);
  currentLyrics.set(emptyLyrics());
  lyricsLoading.set(false);
}
