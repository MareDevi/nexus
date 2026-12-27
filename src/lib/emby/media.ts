import { t } from "nsh/i18n";
import type { WorkMetadata } from "../../sources/catalog";
import type { CatalogPage, LibrarySortKey } from "../../sources/catalog";
export type { LibrarySortKey } from "../../sources/catalog";
import { buildEmbyAuthHeader, normalizeServerUrl, type FetchLike } from "./client";

export interface EmbyMediaStream {
  Index: number;
  Type: "Video" | "Audio" | "Subtitle" | string;
  Codec?: string;
  DisplayTitle?: string;
  Language?: string;
  Title?: string;
  Width?: number;
  Height?: number;
  BitRate?: number;
  BitDepth?: number;
  SampleRate?: number;
  ChannelLayout?: string;
  VideoRange?: string;
  ColorSpace?: string;
  PixelFormat?: string;
  AverageFrameRate?: number;
  Channels?: number;
  IsDefault?: boolean;
  IsExternal?: boolean;
}

export interface EmbyMediaSource {
  Id: string;
  Name?: string;
  Container?: string;
  Size?: number;
  Bitrate?: number;
  MediaStreams?: EmbyMediaStream[];
}

export interface EmbyPerson {
  Id?: string;
  Name: string;
  Role?: string;
  Type: "Actor" | "Director" | "Writer" | "Producer" | string;
  PrimaryImageTag?: string;
}

export interface EmbyUserData {
  Played?: boolean;
  IsFavorite?: boolean;
  PlaybackPositionTicks?: number;
  PlayedPercentage?: number;
}

export interface EmbyChapterInfo {
  StartPositionTicks: number;
  Name?: string;
}

export interface EmbyMediaItem extends WorkMetadata {
  PremiereDate?: string;
  DateCreated?: string;
  RunTimeTicks?: number;
  CommunityRating?: number;
  OfficialRating?: string;
  Overview?: string;
  Genres?: string[];
  Studios?: Array<{ Name: string }>;
  People?: EmbyPerson[];
  MediaSources?: EmbyMediaSource[];
  Chapters?: EmbyChapterInfo[];
  ExternalUrls?: Array<{ Name: string; Url: string }>;
  UserData?: EmbyUserData;
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
}


export interface EmbySessionAuth {
  url: string;
  userId: string;
  token: string;
  deviceId: string;
  deviceName: string;
}

const TICKS_PER_SECOND = 10_000_000;

export function formatRuntimeTicks(ticks?: number): string {
  if (!ticks || ticks <= 0) return "";
  const totalMinutes = Math.round(ticks / TICKS_PER_SECOND / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${Math.max(1, minutes)}m`;
}

export function formatPositionTicks(ticks?: number): string {
  if (!ticks || ticks <= 0) return "00:00";
  const totalSeconds = Math.floor(ticks / TICKS_PER_SECOND);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatFileSizeBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

export function formatBitrateMbps(bitrate?: number): string {
  if (!bitrate || bitrate <= 0) return "";
  return `${(bitrate / 1_000_000).toFixed(1)} Mbps`;
}

export function buildEmbyImageUrl(
  rawUrl: string,
  itemId: string,
  kind: "Primary" | "Backdrop",
  tag?: string,
  maxWidth = 600,
): string {
  const baseUrl = normalizeServerUrl(rawUrl);
  const params = new URLSearchParams({ maxWidth: String(maxWidth), quality: "90" });
  if (tag) {
    params.set("tag", tag);
  }
  return `${baseUrl}/emby/Items/${encodeURIComponent(itemId)}/Images/${kind}?${params.toString()}`;
}

function authHeaders(session: EmbySessionAuth): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Emby-Authorization": buildEmbyAuthHeader(
      session.deviceId,
      session.deviceName,
      session.token,
    ),
    "X-Emby-Token": session.token,
  };
}

export async function fetchResumeItems(
  session: EmbySessionAuth,
  limit = 12,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    Limit: String(limit),
    Recursive: "true",
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres,MediaSources",
    MediaTypes: "Video",
  });
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items/Resume?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.resumeFailed", { status: res.status }));
  const data = (await res.json()) as { Items?: EmbyMediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchLatestItems(
  session: EmbySessionAuth,
  limit = 16,
  parentId?: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    Limit: String(limit),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres,BackdropImageTags",
  });
  if (parentId) {
    params.set("ParentId", parentId);
  }
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items/Latest?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.latestFailed", { status: res.status }));
  const data = (await res.json()) as EmbyMediaItem[] | { Items?: EmbyMediaItem[] };
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchNextUpItems(
  session: EmbySessionAuth,
  limit = 12,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    UserId: session.userId,
    Limit: String(limit),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,BackdropImageTags",
  });
  const res = await fetcher(
    `${baseUrl}/emby/Shows/NextUp?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { Items?: EmbyMediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchLibraryItems(
  session: EmbySessionAuth,
  options: {
    parentId?: string;
    sortBy?: LibrarySortKey;
    unwatchedOnly?: boolean;
    favoritesOnly?: boolean;
    limit?: number;
    startIndex?: number;
    cursor?: string;
  },
  fetcher: FetchLike = fetch,
): Promise<CatalogPage<EmbyMediaItem>> {
  const offset = options.cursor === undefined ? options.startIndex ?? 0 : Number(options.cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t("emby.invalidPageOffset"));
  const limit = options.limit ?? 60;
  const baseUrl = normalizeServerUrl(session.url);
  const sortBy = options.sortBy ?? "DateCreated";
  const sortOrder = sortBy === "SortName" ? "Ascending" : "Descending";
  const params = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "Movie,Series",
    SortBy: sortBy,
    SortOrder: sortOrder,
    Limit: String(limit),
    StartIndex: String(offset),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres",
  });
  if (options.parentId) {
    params.set("ParentId", options.parentId);
  }
  const filters: string[] = [];
  if (options.unwatchedOnly) filters.push("IsUnplayed");
  if (options.favoritesOnly) filters.push("IsFavorite");
  if (filters.length > 0) {
    params.set("Filters", filters.join(","));
  }

  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.libraryFailed", { status: res.status }));
  const data = (await res.json()) as { Items?: EmbyMediaItem[]; TotalRecordCount?: number };
  if (!Array.isArray(data?.Items)) throw new Error(t("emby.invalidLibraryResponse"));
  const items = data.Items;
  const total = data.TotalRecordCount;
  const totalCount = typeof total === "number" && Number.isSafeInteger(total) && total >= 0
    ? total : undefined;
  const next = offset + items.length;
  const more = totalCount === undefined ? items.length === limit : next < totalCount;
  return { items, totalCount, nextCursor: items.length && more ? String(next) : null };
}

export async function fetchItemDetail(
  session: EmbySessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem> {
  const baseUrl = normalizeServerUrl(session.url);
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.detailFailed", { status: res.status }));
  return (await res.json()) as EmbyMediaItem;
}

export async function fetchSeriesEpisodes(
  session: EmbySessionAuth,
  seriesId: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    UserId: session.userId,
    Fields: "Overview,RunTimeTicks,UserData,MediaSources",
  });
  const res = await fetcher(
    `${baseUrl}/emby/Shows/${encodeURIComponent(seriesId)}/Episodes?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.episodesFailed", { status: res.status }));
  const data = (await res.json()) as { Items?: EmbyMediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchSimilarItems(
  session: EmbySessionAuth,
  itemId: string,
  limit = 14,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    UserId: session.userId,
    Limit: String(limit),
    Fields: "ProductionYear,CommunityRating",
  });
  const res = await fetcher(
    `${baseUrl}/emby/Items/${encodeURIComponent(itemId)}/Similar?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) return [];
  const data = (await res.json()) as { Items?: EmbyMediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function searchEmbyItems(
  session: EmbySessionAuth,
  query: string,
  limit = 20,
  fetcher: FetchLike = fetch,
): Promise<EmbyMediaItem[]> {
  const clean = query.trim();
  if (!clean) return [];
  const baseUrl = normalizeServerUrl(session.url);
  const params = new URLSearchParams({
    SearchTerm: clean,
    Recursive: "true",
    IncludeItemTypes: "Movie,Series,Episode",
    Limit: String(limit),
    Fields: "ProductionYear,CommunityRating,Overview",
  });
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.searchFailed", { status: res.status }));
  const data = (await res.json()) as { Items?: EmbyMediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function setItemFavorite(
  session: EmbySessionAuth,
  itemId: string,
  favorite: boolean,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/FavoriteItems/${encodeURIComponent(itemId)}`,
    { method: favorite ? "POST" : "DELETE", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.favoriteUpdateFailed", { status: res.status }));
}

export async function setItemPlayed(
  session: EmbySessionAuth,
  itemId: string,
  played: boolean,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/PlayedItems/${encodeURIComponent(itemId)}`,
    { method: played ? "POST" : "DELETE", headers: authHeaders(session) },
  );
  if (!res.ok) throw new Error(t("emby.playedUpdateFailed", { status: res.status }));
}

export async function hideItemFromResume(
  session: EmbySessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const res = await fetcher(
    `${baseUrl}/emby/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}/HideFromResume?Hide=true`,
    { method: "POST", headers: authHeaders(session) },
  );
  if (res.status === 404 || res.status === 405) {
    await setItemPlayed(session, itemId, false, fetcher);
    return;
  }
  if (!res.ok) throw new Error(t("emby.hideFromResumeFailed", { status: res.status }));
}
