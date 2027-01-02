import { t } from "nsh/i18n";
import { fetchUserViews, normalizeServerUrl, type FetchLike } from "./client";
import { getMediaBrowserFlavor, type MediaBrowserFlavor } from "./flavors";
import {
  fetchItemDetail,
  type MediaItem,
  type MediaSessionAuth,
  type MediaSource,
  type MediaStream,
} from "./media";
import { TICKS_PER_SECOND, buildExternalSubtitleUrl } from "./playback";
import { resolveServerKind, type MediaLibraryView } from "./types";

export interface MusicAudioQuality {
  codec?: string;
  bitDepth?: number;
  sampleRate?: number;
  bitrate?: number;
  channels?: number;
  badgeLabel: string;
}

export interface MusicArtistRef {
  Id?: string;
  Name: string;
  Role?: string;
  ImageTags?: Record<string, string>;
}

export interface MusicTrack extends MediaItem {
  Album?: string;
  AlbumId?: string;
  AlbumArtist?: string;
  AlbumArtistIds?: string[];
  AlbumArtists?: MusicArtistRef[];
  Artists?: string[];
  ArtistItems?: MusicArtistRef[];
  Container?: string;
  PlaylistItemId?: string;
  PlayCount?: number;
  MediaType?: string;
}

export interface MusicAlbum extends MediaItem {
  AlbumArtist?: string;
  AlbumArtistIds?: string[];
  AlbumArtists?: MusicArtistRef[];
  Artists?: string[];
  ArtistItems?: MusicArtistRef[];
  ChildCount?: number;
  MediaType?: string;
}

export interface MusicArtist extends MediaItem {
  AlbumCount?: number;
  SongCount?: number;
  MediaType?: string;
}

export interface MusicPlaylist extends MediaItem {
  ChildCount?: number;
  MediaType?: string;
  PlaylistMediaType?: string;
  OwnerUserId?: string;
  IsPublic?: boolean;
}

export interface MusicLyricLine {
  startSeconds: number | null;
  text: string;
}

export interface MusicLyricsResult {
  synced: boolean;
  lines: MusicLyricLine[];
  source: "native" | "lrc" | "none";
}

export class PlaylistPermissionError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PlaylistPermissionError";
    this.status = status;
  }
}

export interface MusicAlbumOptions {
  parentId?: string;
  artistId?: string;
  sortBy?: string;
  favoritesOnly?: boolean;
  searchTerm?: string;
  limit?: number;
  startIndex?: number;
}

export interface MusicArtistOptions {
  parentId?: string;
  searchTerm?: string;
  limit?: number;
  startIndex?: number;
}

export interface MusicTrackOptions {
  parentId?: string;
  favoritesOnly?: boolean;
  searchTerm?: string;
  sortBy?: string;
  limit?: number;
  startIndex?: number;
}

export interface MusicPlaylistOptions {
  parentId?: string;
  limit?: number;
  startIndex?: number;
}

export interface MusicSearchOptions {
  parentId?: string;
  limit?: number;
  startIndex?: number;
}

export interface MusicSearchResult {
  albums: MusicAlbum[];
  artists: MusicArtist[];
  tracks: MusicTrack[];
}

export interface MusicPlaybackReportPayload {
  ItemId: string;
  MediaSourceId?: string;
  PlaySessionId: string;
  PositionTicks?: number;
  IsPaused?: boolean;
  IsMuted?: boolean;
  VolumeLevel?: number;
  EventName?: string;
}

const MUSIC_ALBUM_FIELDS =
  "Overview,ProductionYear,Genres,Tags,ProviderIds,DateCreated,RunTimeTicks,UserData,MediaSources,ChildCount";
const MUSIC_TRACK_FIELDS =
  "Overview,Genres,Tags,ProviderIds,DateCreated,RunTimeTicks,UserData,MediaSources,Album,AlbumId,AlbumArtist,AlbumArtists,Artists,ArtistItems";
const MUSIC_ARTIST_FIELDS = "Overview,Genres,Tags,ProviderIds,DateCreated,MediaSources";
const MUSIC_PLAYLIST_FIELDS =
  "Overview,ChildCount,ProviderIds,DateCreated,UserData,MediaSources";
const DEFAULT_LIMIT = 60;
const DEFAULT_ARTIST_TOP_TRACKS_LIMIT = 10;

export const MUSIC_BROWSE_PAGE_SIZE = DEFAULT_LIMIT;

export interface MusicPlaylistPage {
  items: MusicPlaylist[];
  rawCount: number;
}

function sessionFlavor(session: MediaSessionAuth): MediaBrowserFlavor {
  return getMediaBrowserFlavor(resolveServerKind(session));
}

function authHeaders(session: MediaSessionAuth, includeContentType = false): Record<string, string> {
  const flavor = sessionFlavor(session);
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...flavor.buildAuthHeaders(session.deviceId, session.deviceName, session.token),
  };
  if (includeContentType) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

function buildUrl(
  session: MediaSessionAuth,
  path: string,
  params?: URLSearchParams,
): string {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const query = params && params.size > 0 ? `?${params.toString()}` : "";
  return `${baseUrl}${flavor.pathPrefix}${path}${query}`;
}

async function fetchItems<T>(
  session: MediaSessionAuth,
  params: URLSearchParams,
  fetcher: FetchLike,
): Promise<T[]> {
  const res = await fetcher(
    buildUrl(session, `/Users/${encodeURIComponent(session.userId)}/Items`, params),
    {
      method: "GET",
      headers: authHeaders(session),
    },
  );
  if (!res.ok) {
    throw new Error(t("emby.libraryFailed", { status: res.status }));
  }
  const data = (await res.json()) as { Items?: T[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

function assertPlaylistMutationOk(res: Response): void {
  if (res.status === 401 || res.status === 403 || res.status === 405) {
    throw new PlaylistPermissionError(
      `Playlist changes are not permitted on this server (HTTP ${res.status})`,
      res.status,
    );
  }
  if (!res.ok) {
    throw new Error(t("emby.libraryFailed", { status: res.status }));
  }
}

export function isMusicLibraryView(view: MediaLibraryView): boolean {
  return view.CollectionType?.toLowerCase() === "music";
}

export async function fetchMusicViews(
  session: MediaSessionAuth,
  fetcher: FetchLike = fetch,
): Promise<MediaLibraryView[]> {
  const views = await fetchUserViews(
    session.url,
    session.userId,
    session.token,
    session.deviceId,
    session.deviceName,
    fetcher,
    resolveServerKind(session),
  );
  return views.filter(isMusicLibraryView);
}

export async function fetchMusicAlbums(
  session: MediaSessionAuth,
  options: MusicAlbumOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicAlbum[]> {
  const sortBy = options.sortBy ?? "SortName";
  const params = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "MusicAlbum",
    SortBy: sortBy,
    SortOrder: sortBy === "SortName" ? "Ascending" : "Descending",
    Limit: String(options.limit ?? DEFAULT_LIMIT),
    StartIndex: String(options.startIndex ?? 0),
    Fields: MUSIC_ALBUM_FIELDS,
  });
  if (options.parentId) {
    params.set("ParentId", options.parentId);
  }
  if (options.artistId) {
    params.set("ArtistIds", options.artistId);
  }
  if (options.favoritesOnly) {
    params.set("Filters", "IsFavorite");
  }
  const searchTerm = options.searchTerm?.trim();
  if (searchTerm) {
    params.set("SearchTerm", searchTerm);
  }
  return fetchItems<MusicAlbum>(session, params, fetcher);
}

/**
 * Sorts tracks by disc (`ParentIndexNumber`, defaulting to 1) and then track
 * number (`IndexNumber`), preserving the original order for tracks without a
 * usable index. Does not mutate the input array.
 */
export function sortAlbumTracks(tracks: MusicTrack[]): MusicTrack[] {
  const decorated = tracks.map((track, originalIndex) => ({ track, originalIndex }));
  decorated.sort((a, b) => {
    const discA = a.track.ParentIndexNumber ?? 1;
    const discB = b.track.ParentIndexNumber ?? 1;
    if (discA !== discB) {
      return discA - discB;
    }
    const indexA =
      typeof a.track.IndexNumber === "number" && Number.isFinite(a.track.IndexNumber)
        ? a.track.IndexNumber
        : Number.POSITIVE_INFINITY;
    const indexB =
      typeof b.track.IndexNumber === "number" && Number.isFinite(b.track.IndexNumber)
        ? b.track.IndexNumber
        : Number.POSITIVE_INFINITY;
    if (indexA !== indexB) {
      return indexA - indexB;
    }
    return a.originalIndex - b.originalIndex;
  });
  return decorated.map((entry) => entry.track);
}

export async function fetchAlbumTracks(
  session: MediaSessionAuth,
  albumId: string,
  fetcher: FetchLike = fetch,
): Promise<MusicTrack[]> {
  const params = new URLSearchParams({
    ParentId: albumId,
    Recursive: "true",
    IncludeItemTypes: "Audio",
    SortBy: "ParentIndexNumber,IndexNumber",
    SortOrder: "Ascending",
    Fields: MUSIC_TRACK_FIELDS,
  });
  const tracks = await fetchItems<MusicTrack>(session, params, fetcher);
  return sortAlbumTracks(tracks);
}

export async function fetchMusicArtists(
  session: MediaSessionAuth,
  options: MusicArtistOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicArtist[]> {
  const params = new URLSearchParams({
    UserId: session.userId,
    Recursive: "true",
    SortBy: "SortName",
    SortOrder: "Ascending",
    Limit: String(options.limit ?? DEFAULT_LIMIT),
    StartIndex: String(options.startIndex ?? 0),
    Fields: MUSIC_ARTIST_FIELDS,
  });
  if (options.parentId) {
    params.set("ParentId", options.parentId);
  }
  const searchTerm = options.searchTerm?.trim();
  if (searchTerm) {
    params.set("SearchTerm", searchTerm);
  }
  const res = await fetcher(buildUrl(session, "/Artists/AlbumArtists", params), {
    method: "GET",
    headers: authHeaders(session),
  });
  if (!res.ok) {
    throw new Error(t("emby.libraryFailed", { status: res.status }));
  }
  const data = (await res.json()) as { Items?: MusicArtist[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchArtistDetail(
  session: MediaSessionAuth,
  artistId: string,
  fetcher: FetchLike = fetch,
): Promise<MusicArtist> {
  return (await fetchItemDetail(session, artistId, fetcher)) as MusicArtist;
}

export async function fetchArtistTopTracks(
  session: MediaSessionAuth,
  artistId: string,
  limit = DEFAULT_ARTIST_TOP_TRACKS_LIMIT,
  fetcher: FetchLike = fetch,
): Promise<MusicTrack[]> {
  const params = new URLSearchParams({
    ArtistIds: artistId,
    Recursive: "true",
    IncludeItemTypes: "Audio",
    SortBy: "PlayCount,SortName",
    SortOrder: "Descending",
    Limit: String(limit),
    Fields: MUSIC_TRACK_FIELDS,
  });
  return fetchItems<MusicTrack>(session, params, fetcher);
}

export async function fetchMusicTracks(
  session: MediaSessionAuth,
  options: MusicTrackOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicTrack[]> {
  const sortBy = options.sortBy ?? "SortName";
  const params = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "Audio",
    SortBy: sortBy,
    SortOrder: sortBy === "SortName" ? "Ascending" : "Descending",
    Limit: String(options.limit ?? DEFAULT_LIMIT),
    StartIndex: String(options.startIndex ?? 0),
    Fields: MUSIC_TRACK_FIELDS,
  });
  if (options.parentId) {
    params.set("ParentId", options.parentId);
  }
  if (options.favoritesOnly) {
    params.set("Filters", "IsFavorite");
  }
  const searchTerm = options.searchTerm?.trim();
  if (searchTerm) {
    params.set("SearchTerm", searchTerm);
  }
  return fetchItems<MusicTrack>(session, params, fetcher);
}

export async function fetchMusicPlaylistsPage(
  session: MediaSessionAuth,
  options: MusicPlaylistOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicPlaylistPage> {
  const params = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "Playlist",
    SortBy: "SortName",
    SortOrder: "Ascending",
    Limit: String(options.limit ?? DEFAULT_LIMIT),
    StartIndex: String(options.startIndex ?? 0),
    Fields: MUSIC_PLAYLIST_FIELDS,
  });
  if (options.parentId) {
    params.set("ParentId", options.parentId);
  }
  const raw = await fetchItems<MusicPlaylist>(session, params, fetcher);
  const items = raw.filter((playlist) => {
    const mediaType = (playlist.PlaylistMediaType ?? playlist.MediaType ?? "").trim().toLowerCase();
    return !mediaType || mediaType === "audio";
  });
  return { items, rawCount: raw.length };
}

export async function fetchMusicPlaylists(
  session: MediaSessionAuth,
  options: MusicPlaylistOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicPlaylist[]> {
  return (await fetchMusicPlaylistsPage(session, options, fetcher)).items;
}

export async function fetchPlaylistTracks(
  session: MediaSessionAuth,
  playlistId: string,
  fetcher: FetchLike = fetch,
): Promise<MusicTrack[]> {
  const params = new URLSearchParams({
    UserId: session.userId,
    Fields: MUSIC_TRACK_FIELDS,
  });
  const res = await fetcher(
    buildUrl(session, `/Playlists/${encodeURIComponent(playlistId)}/Items`, params),
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) {
    throw new Error(t("emby.libraryFailed", { status: res.status }));
  }
  const data = (await res.json()) as { Items?: MusicTrack[] };
  const items = Array.isArray(data?.Items) ? data.Items : [];
  return items.map((item) => ({ ...item }));
}

export async function createMusicPlaylist(
  session: MediaSessionAuth,
  name: string,
  itemIds: string[],
  fetcher: FetchLike = fetch,
): Promise<MusicPlaylist> {
  const params = new URLSearchParams({
    Name: name,
    MediaType: "Audio",
    UserId: session.userId,
  });
  if (itemIds.length > 0) {
    params.set("Ids", itemIds.join(","));
  }
  const res = await fetcher(buildUrl(session, "/Playlists", params), {
    method: "POST",
    headers: authHeaders(session),
  });
  assertPlaylistMutationOk(res);
  let created: Partial<MusicPlaylist> = {};
  try {
    const parsed = (await res.json()) as Partial<MusicPlaylist> | null;
    if (parsed && typeof parsed === "object") {
      created = parsed;
    }
  } catch {
    // Some servers return an empty body for playlist creation.
  }
  return {
    ...created,
    Id: typeof created.Id === "string" ? created.Id : "",
    Name: typeof created.Name === "string" && created.Name ? created.Name : name,
    Type: typeof created.Type === "string" ? created.Type : "Playlist",
    MediaType: created.MediaType ?? "Audio",
  };
}

export async function addTracksToPlaylist(
  session: MediaSessionAuth,
  playlistId: string,
  itemIds: string[],
  fetcher: FetchLike = fetch,
): Promise<void> {
  if (itemIds.length === 0) {
    return;
  }
  const params = new URLSearchParams({
    Ids: itemIds.join(","),
    UserId: session.userId,
  });
  const res = await fetcher(
    buildUrl(session, `/Playlists/${encodeURIComponent(playlistId)}/Items`, params),
    { method: "POST", headers: authHeaders(session) },
  );
  assertPlaylistMutationOk(res);
}

export async function removeTracksFromPlaylist(
  session: MediaSessionAuth,
  playlistId: string,
  entryIds: string[],
  fetcher: FetchLike = fetch,
): Promise<void> {
  if (entryIds.length === 0) {
    return;
  }
  const params = new URLSearchParams({ EntryIds: entryIds.join(",") });
  const res = await fetcher(
    buildUrl(session, `/Playlists/${encodeURIComponent(playlistId)}/Items`, params),
    { method: "DELETE", headers: authHeaders(session) },
  );
  assertPlaylistMutationOk(res);
}

export async function searchMusic(
  session: MediaSessionAuth,
  query: string,
  options: MusicSearchOptions = {},
  fetcher: FetchLike = fetch,
): Promise<MusicSearchResult> {
  const term = query.trim();
  if (!term) {
    return { albums: [], artists: [], tracks: [] };
  }
  const limit = options.limit ?? 20;
  const startIndex = options.startIndex ?? 0;
  const base = {
    parentId: options.parentId,
    searchTerm: term,
    limit,
    startIndex,
  };
  const [albums, artists, tracks] = await Promise.all([
    fetchMusicAlbums(session, base, fetcher),
    fetchMusicArtists(session, base, fetcher),
    fetchMusicTracks(session, base, fetcher),
  ]);
  return { albums, artists, tracks };
}

const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const LRC_METADATA_RE = /^\[[a-zA-Z][a-zA-Z0-9_-]*:[^\]]*\]$/;
const SRT_TIMING_RE =
  /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}(?:\s+.*)?$/;
const SRT_BREAK_TAG_RE = /<br\s*\/?>/gi;
const SRT_HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/g;
const ASS_OVERRIDE_TAG_RE = /\{\\[^}]*\}/g;

function stripLyricMarkup(text: string): string {
  return text
    .replace(SRT_BREAK_TAG_RE, " ")
    .replace(SRT_HTML_TAG_RE, "")
    .replace(ASS_OVERRIDE_TAG_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseLrcLyrics(raw: string): MusicLyricsResult {
  const cleaned = raw.replace(/^\uFEFF/, "");
  if (!cleaned.trim()) {
    return { synced: false, lines: [], source: "none" };
  }

  const timed: Array<{ line: MusicLyricLine; order: number }> = [];
  const staticLines: MusicLyricLine[] = [];
  let order = 0;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    LRC_TIMESTAMP_RE.lastIndex = 0;
    const stamps: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = LRC_TIMESTAMP_RE.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ? Number(match[3]) / 10 ** match[3].length : 0;
      if (!Number.isFinite(minutes) || !Number.isFinite(seconds) || !Number.isFinite(fraction)) {
        continue;
      }
      stamps.push(minutes * 60 + seconds + fraction);
    }

    if (stamps.length > 0) {
      const text = line.replace(LRC_TIMESTAMP_RE, "").trim();
      if (!text) continue;
      for (const startSeconds of stamps) {
        timed.push({
          line: { startSeconds, text },
          order: order++,
        });
      }
      continue;
    }

    if (LRC_METADATA_RE.test(line)) continue;
    staticLines.push({ startSeconds: null, text: line });
  }

  if (timed.length > 0) {
    timed.sort((a, b) => {
      const diff = (a.line.startSeconds ?? 0) - (b.line.startSeconds ?? 0);
      return diff !== 0 ? diff : a.order - b.order;
    });
    return {
      synced: true,
      lines: timed.map((entry) => entry.line),
      source: "lrc",
    };
  }

  if (staticLines.length > 0) {
    return { synced: false, lines: staticLines, source: "lrc" };
  }
  return { synced: false, lines: [], source: "none" };
}

export function parseSrtLyrics(raw: string): MusicLyricsResult {
  const cleaned = raw.replace(/^\uFEFF/, "");
  if (!cleaned.trim()) {
    return { synced: false, lines: [], source: "none" };
  }

  const lines: MusicLyricLine[] = [];
  for (const block of cleaned.split(/\r?\n\s*\r?\n/)) {
    const rows = block
      .split(/\r?\n/)
      .map((row) => row.trim())
      .filter(Boolean);
    const timingIndex = rows.findIndex((row) => SRT_TIMING_RE.test(row));
    if (timingIndex < 0) continue;
    const match = SRT_TIMING_RE.exec(rows[timingIndex]);
    if (!match) continue;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const fraction = Number(match[4]) / 10 ** match[4].length;
    if (
      !Number.isFinite(hours) ||
      !Number.isFinite(minutes) ||
      !Number.isFinite(seconds) ||
      !Number.isFinite(fraction)
    ) {
      continue;
    }
    const text = stripLyricMarkup(rows.slice(timingIndex + 1).join(" "));
    if (!text) continue;
    lines.push({
      startSeconds: hours * 3600 + minutes * 60 + seconds + fraction,
      text,
    });
  }

  if (lines.length === 0) {
    return parseLrcLyrics(raw);
  }
  lines.sort((a, b) => (a.startSeconds ?? 0) - (b.startSeconds ?? 0));
  return { synced: true, lines, source: "lrc" };
}

function normalizeNativeLyricsLines(
  payload: unknown,
): MusicLyricLine[] {
  if (!payload || typeof payload !== "object") return [];
  const record = payload as {
    Lyrics?: unknown;
    lyrics?: unknown;
  };
  const rawLines = Array.isArray(record.Lyrics)
    ? record.Lyrics
    : Array.isArray(record.lyrics)
      ? record.lyrics
      : [];
  const lines: MusicLyricLine[] = [];
  for (const rawLine of rawLines) {
    if (!rawLine || typeof rawLine !== "object") continue;
    const entry = rawLine as {
      Text?: unknown;
      text?: unknown;
      Start?: unknown;
      start?: unknown;
      StartTicks?: unknown;
      startTicks?: unknown;
    };
    const text = typeof entry.Text === "string"
      ? entry.Text
      : typeof entry.text === "string"
        ? entry.text
        : "";
    const trimmed = text.trim();
    if (!trimmed) continue;
    const rawStart = entry.Start ?? entry.start ?? entry.StartTicks ?? entry.startTicks;
    const startSeconds = typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart >= 0
      ? rawStart / TICKS_PER_SECOND
      : null;
    lines.push({ startSeconds, text: trimmed });
  }
  return lines;
}

async function fetchNativeLyrics(
  session: MediaSessionAuth,
  track: MusicTrack,
  fetcher: FetchLike,
): Promise<MusicLyricsResult | null> {
  const res = await fetcher(
    buildUrl(session, `/Audio/${encodeURIComponent(track.Id)}/Lyrics`),
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) return null;
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return null;
  }
  const lines = normalizeNativeLyricsLines(payload);
  if (lines.length === 0) return null;
  const synced = lines.some((line) => line.startSeconds !== null);
  if (synced) {
    lines.sort((a, b) => {
      if (a.startSeconds === null) return 1;
      if (b.startSeconds === null) return -1;
      return a.startSeconds - b.startSeconds;
    });
  }
  return { synced, lines, source: "native" };
}

function lyricStreamScore(stream: MediaStream): number {
  const type = stream.Type?.trim().toLowerCase();
  const codec = stream.Codec?.trim().toLowerCase() ?? "";
  if (type === "lyric") return 3;
  if (codec.startsWith("lrc")) return stream.IsExternal ? 4 : 2;
  return stream.IsExternal ? 2 : 1;
}

function isLyricStream(stream: MediaStream): boolean {
  const type = stream.Type?.trim().toLowerCase();
  if (type === "lyric") return true;
  if (type !== "subtitle") return false;
  const codec = stream.Codec?.trim().toLowerCase() ?? "";
  if (codec.startsWith("lrc")) return true;
  // Emby reports embedded FLAC/USLT lyrics as a text subtitle titled "Lyrics".
  return (stream.Title ?? "").trim().toLowerCase() === "lyrics";
}

interface LyricStreamCandidate {
  source: MediaSource;
  stream: MediaStream;
  order: number;
}

function findLyricStreams(track: MusicTrack): LyricStreamCandidate[] {
  const candidates: LyricStreamCandidate[] = [];
  let order = 0;
  for (const source of track.MediaSources ?? []) {
    if (!Array.isArray(source.MediaStreams)) continue;
    for (const stream of source.MediaStreams) {
      if (isLyricStream(stream)) {
        candidates.push({ source, stream, order: order++ });
      }
    }
  }
  // Prefer external synced LRC over embedded untimed text.
  candidates.sort((a, b) => {
    const diff = lyricStreamScore(b.stream) - lyricStreamScore(a.stream);
    return diff !== 0 ? diff : a.order - b.order;
  });
  return candidates;
}

function lyricRequestFormat(session: MediaSessionAuth, stream: MediaStream): string {
  const codec = stream.Codec?.trim().toLowerCase() ?? "";
  if (sessionFlavor(session).kind !== "emby") {
    return codec || "lrc";
  }
  // Emby's SubtitleEncoder has no LRC writer and answers Stream.lrc with an
  // empty 200; SRT conversion keeps the LRC timings. Embedded text lyrics are
  // exposed as plain text via .txt.
  if (codec.startsWith("lrc") || stream.Type?.trim().toLowerCase() === "lyric") {
    return "srt";
  }
  if (codec === "text") return "txt";
  return "srt";
}

async function fetchStreamLyrics(
  session: MediaSessionAuth,
  track: MusicTrack,
  candidate: LyricStreamCandidate,
  fetcher: FetchLike,
): Promise<MusicLyricsResult | null> {
  const mediaSourceId = candidate.source.Id || track.Id;
  const format = lyricRequestFormat(session, candidate.stream);
  const lyricStream: MediaStream = { ...candidate.stream, Codec: format };
  const url = buildExternalSubtitleUrl(session, track.Id, mediaSourceId, lyricStream);
  if (!url) return null;
  try {
    const res = await fetcher(url, { method: "GET", headers: authHeaders(session) });
    if (!res.ok) return null;
    const raw = await res.text();
    if (!raw.trim()) return null;
    const parsed = format === "srt" ? parseSrtLyrics(raw) : parseLrcLyrics(raw);
    return parsed.lines.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchLrcLyrics(
  session: MediaSessionAuth,
  track: MusicTrack,
  fetcher: FetchLike,
): Promise<MusicLyricsResult | null> {
  for (const candidate of findLyricStreams(track)) {
    const result = await fetchStreamLyrics(session, track, candidate, fetcher);
    if (result) return result;
  }
  return null;
}

export async function fetchTrackLyrics(
  session: MediaSessionAuth,
  track: MusicTrack,
  fetcher: FetchLike = fetch,
): Promise<MusicLyricsResult> {
  try {
    const flavor = sessionFlavor(session);
    if (flavor.supportsNativeLyrics) {
      try {
        const native = await fetchNativeLyrics(session, track, fetcher);
        if (native) return native;
      } catch {
        // Fall through to sidecar LRC lookup.
      }
    }
    try {
      const lrc = await fetchLrcLyrics(session, track, fetcher);
      if (lrc) return lrc;
    } catch {
      // Fall through to empty result.
    }
  } catch {
    // Never throw to lyrics callers.
  }
  return { synced: false, lines: [], source: "none" };
}

function normalizeCodec(raw?: string): string | undefined {
  const first = raw?.split(",")[0]?.trim().toLowerCase();
  return first ? first : undefined;
}

export function extractAudioQuality(track: MusicTrack): MusicAudioQuality | null {
  const sources = track.MediaSources ?? [];
  let source: MediaSource | undefined;
  let stream: MediaStream | undefined;
  for (const candidate of sources) {
    const audioStream = candidate.MediaStreams?.find((entry) => entry.Type === "Audio");
    if (audioStream) {
      source = candidate;
      stream = audioStream;
      break;
    }
  }
  if (!source) {
    source = sources[0];
  }

  const codec = normalizeCodec(stream?.Codec ?? source?.Container ?? track.Container);
  const bitDepth = positiveNumber(stream?.BitDepth);
  const sampleRate = positiveNumber(stream?.SampleRate);
  const bitrate = positiveNumber(stream?.BitRate ?? source?.Bitrate);
  const channels = positiveNumber(stream?.Channels);

  if (!codec && bitDepth === undefined && sampleRate === undefined && bitrate === undefined) {
    return null;
  }

  const codecLabel = codec ? codec.toUpperCase() : "";
  let detail = "";
  if (bitDepth !== undefined && sampleRate !== undefined) {
    detail = `${bitDepth}/${String(Number((sampleRate / 1000).toFixed(2)))}`;
  } else if (bitrate !== undefined) {
    detail = `${Math.round(bitrate / 1000)}k`;
  } else if (sampleRate !== undefined) {
    detail = `${String(Number((sampleRate / 1000).toFixed(2)))}kHz`;
  } else if (bitDepth !== undefined) {
    detail = `${bitDepth}bit`;
  } else if (channels !== undefined) {
    detail = `${channels}ch`;
  }
  const badgeLabel = [codecLabel, detail].filter(Boolean).join(" ");

  return {
    ...(codec !== undefined ? { codec } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
    ...(bitrate !== undefined ? { bitrate } : {}),
    ...(channels !== undefined ? { channels } : {}),
    badgeLabel,
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

async function postMusicPlayback(
  session: MediaSessionAuth,
  path: string,
  body: Record<string, unknown>,
  fetcher: FetchLike,
): Promise<void> {
  try {
    await fetcher(buildUrl(session, path), {
      method: "POST",
      headers: authHeaders(session, true),
      body: JSON.stringify(body),
    });
  } catch {
    // Playback reporting is best-effort and must not interrupt music playback.
  }
}

export async function reportMusicPlaybackStart(
  session: MediaSessionAuth,
  payload: MusicPlaybackReportPayload,
  fetcher: FetchLike = fetch,
): Promise<void> {
  await postMusicPlayback(
    session,
    "/Sessions/Playing",
    {
      ItemId: payload.ItemId,
      MediaSourceId: payload.MediaSourceId,
      PlaySessionId: payload.PlaySessionId,
      PositionTicks: payload.PositionTicks ?? 0,
      IsPaused: payload.IsPaused ?? false,
      IsMuted: payload.IsMuted ?? false,
      VolumeLevel: payload.VolumeLevel ?? 100,
      PlayMethod: "DirectPlay",
      CanSeek: true,
      EventName: payload.EventName,
    },
    fetcher,
  );
}

export async function reportMusicPlaybackProgress(
  session: MediaSessionAuth,
  payload: MusicPlaybackReportPayload,
  fetcher: FetchLike = fetch,
): Promise<void> {
  await postMusicPlayback(
    session,
    "/Sessions/Playing/Progress",
    {
      ItemId: payload.ItemId,
      MediaSourceId: payload.MediaSourceId,
      PlaySessionId: payload.PlaySessionId,
      PositionTicks: payload.PositionTicks ?? 0,
      IsPaused: payload.IsPaused ?? false,
      IsMuted: payload.IsMuted ?? false,
      VolumeLevel: payload.VolumeLevel ?? 100,
      PlayMethod: "DirectPlay",
      CanSeek: true,
      EventName: payload.EventName ?? "TimeUpdate",
    },
    fetcher,
  );
}

export async function reportMusicPlaybackStopped(
  session: MediaSessionAuth,
  payload: MusicPlaybackReportPayload,
  fetcher: FetchLike = fetch,
): Promise<void> {
  await postMusicPlayback(
    session,
    "/Sessions/Playing/Stopped",
    {
      ItemId: payload.ItemId,
      MediaSourceId: payload.MediaSourceId,
      PlaySessionId: payload.PlaySessionId,
      PositionTicks: payload.PositionTicks ?? 0,
    },
    fetcher,
  );
}

export function buildTrackStreamUrl(
  session: MediaSessionAuth,
  track: MusicTrack,
  playSessionId?: string,
): string {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  return flavor.buildAudioDirectPlayUrl(baseUrl, {
    itemId: track.Id,
    mediaSourceId: track.MediaSources?.[0]?.Id,
    deviceId: session.deviceId,
    token: session.token,
    playSessionId,
  });
}
