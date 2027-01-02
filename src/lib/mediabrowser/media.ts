import { t } from "nsh/i18n";
import type { CatalogPage, LibrarySortKey, WorkMetadata } from "../../sources/catalog";
export type { LibrarySortKey } from "../../sources/catalog";
import { normalizeServerUrl, type FetchLike } from "./client";
import { getMediaBrowserFlavor } from "./flavors";
import { resolveServerKind, type MediaServerKind } from "./types";

export interface MediaStream {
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
  DeliveryUrl?: string;
}

export interface MediaSource {
  Id: string;
  Name?: string;
  Container?: string;
  Size?: number;
  Bitrate?: number;
  MediaStreams?: MediaStream[];
}

export interface MediaPerson {
  Id?: string;
  Name: string;
  Role?: string;
  Type: "Actor" | "Director" | "Writer" | "Producer" | string;
  PrimaryImageTag?: string;
}

export interface MediaUserData {
  Played?: boolean;
  IsFavorite?: boolean;
  PlaybackPositionTicks?: number;
  PlayedPercentage?: number;
  LastPlayedDate?: string;
}

export interface MediaChapterInfo {
  StartPositionTicks: number;
  Name?: string;
}

export interface MediaItem extends WorkMetadata {
  PremiereDate?: string;
  DateCreated?: string;
  RunTimeTicks?: number;
  CommunityRating?: number;
  OfficialRating?: string;
  Overview?: string;
  Genres?: string[];
  Tags?: string[];
  ProductionLocations?: string[];
  Studios?: Array<{ Name: string }>;
  People?: MediaPerson[];
  MediaSources?: MediaSource[];
  Chapters?: MediaChapterInfo[];
  ExternalUrls?: Array<{ Name: string; Url: string }>;
  UserData?: MediaUserData;
  ImageTags?: Record<string, string>;
  BackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ParentBackdropImageTags?: string[];
  ParentLogoItemId?: string;
  ParentLogoImageTag?: string;
}

export interface MediaSessionAuth {
  kind?: MediaServerKind;
  url: string;
  userId: string;
  token: string;
  deviceId: string;
  deviceName: string;
}

const TICKS_PER_SECOND = 10_000_000;

export interface MediaHttpError extends Error {
  status?: number;
}

function withHttpStatus<T extends Error>(error: T, status: number): T & { status: number } {
  (error as T & { status?: number }).status = status;
  return error as T & { status: number };
}

function isAuthStatus(status: number): boolean {
  return status === 401 || status === 403;
}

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

export function buildImageUrl(
  rawUrl: string,
  itemId: string,
  kind: "Primary" | "Backdrop" | "Logo",
  tag?: string,
  maxWidth = 600,
  serverKind: MediaServerKind = "emby",
): string {
  const baseUrl = normalizeServerUrl(rawUrl);
  const flavor = getMediaBrowserFlavor(serverKind);
  const params = new URLSearchParams({ maxWidth: String(maxWidth), quality: "90" });
  if (tag) {
    params.set("tag", tag);
  }
  return `${baseUrl}${flavor.pathPrefix}/Items/${encodeURIComponent(itemId)}/Images/${kind}?${params.toString()}`;
}

export function resolveBackdropImageUrl(
  rawUrl: string,
  item: Pick<MediaItem, "Id" | "BackdropImageTags" | "ParentBackdropItemId" | "ParentBackdropImageTags">,
  maxWidth = 1920,
  serverKind: MediaServerKind = "emby",
): string | null {
  if (!rawUrl) return null;
  const ownTag = item.BackdropImageTags?.[0];
  if (ownTag) {
    return buildImageUrl(rawUrl, item.Id, "Backdrop", ownTag, maxWidth, serverKind);
  }
  const parentTag = item.ParentBackdropImageTags?.[0];
  if (item.ParentBackdropItemId && parentTag) {
    return buildImageUrl(rawUrl, item.ParentBackdropItemId, "Backdrop", parentTag, maxWidth, serverKind);
  }
  return null;
}

export function resolveLogoImageUrl(
  rawUrl: string,
  item: Pick<MediaItem, "Id" | "ImageTags" | "ParentLogoItemId" | "ParentLogoImageTag">,
  maxWidth = 800,
  serverKind: MediaServerKind = "emby",
): string | null {
  if (!rawUrl) return null;
  const logoTag = item.ImageTags?.Logo;
  if (logoTag) {
    return buildImageUrl(rawUrl, item.Id, "Logo", logoTag, maxWidth, serverKind);
  }
  if (item.ParentLogoItemId && item.ParentLogoImageTag) {
    return buildImageUrl(
      rawUrl,
      item.ParentLogoItemId,
      "Logo",
      item.ParentLogoImageTag,
      maxWidth,
      serverKind,
    );
  }
  return null;
}

export function buildEmbyImageUrl(
  rawUrl: string,
  itemId: string,
  kind: "Primary" | "Backdrop" | "Logo",
  tag?: string,
  maxWidth = 600,
): string {
  return buildImageUrl(rawUrl, itemId, kind, tag, maxWidth, "emby");
}

function sessionFlavor(session: MediaSessionAuth) {
  return getMediaBrowserFlavor(resolveServerKind(session));
}

function authHeaders(session: MediaSessionAuth): Record<string, string> {
  const flavor = sessionFlavor(session);
  return {
    Accept: "application/json",
    ...flavor.buildAuthHeaders(session.deviceId, session.deviceName, session.token),
  };
}

export async function fetchResumeItems(
  session: MediaSessionAuth,
  limit = 12,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    Limit: String(limit),
    Recursive: "true",
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres,Tags,ProductionLocations,ProviderIds,DateCreated",
    MediaTypes: "Video",
  });
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items/Resume?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.resumeFailed", { status: res.status })), res.status);
  const data = (await res.json()) as { Items?: MediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchLatestItems(
  session: MediaSessionAuth,
  limit = 16,
  parentId?: string,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    Limit: String(limit),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres,Tags,ProductionLocations,BackdropImageTags,ProviderIds,DateCreated",
  });
  if (parentId) {
    params.set("ParentId", parentId);
  }
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items/Latest?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.latestFailed", { status: res.status })), res.status);
  const data = (await res.json()) as MediaItem[] | { Items?: MediaItem[] };
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchNextUpItems(
  session: MediaSessionAuth,
  limit = 12,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    UserId: session.userId,
    Limit: String(limit),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,Genres,Tags,ProductionLocations,BackdropImageTags,ProviderIds,DateCreated",
  });
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Shows/NextUp?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) {
    throw withHttpStatus(
      new Error(
        isAuthStatus(res.status)
          ? t("emby.sessionExpired")
          : `${t("library.loadHomeFailed")} (HTTP ${res.status})`,
      ),
      res.status,
    );
  }
  const data = (await res.json()) as { Items?: MediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchLibraryItems(
  session: MediaSessionAuth,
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
): Promise<CatalogPage<MediaItem>> {
  const offset = options.cursor === undefined ? options.startIndex ?? 0 : Number(options.cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t("emby.invalidPageOffset"));
  const limit = options.limit ?? 60;
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const sortBy = options.sortBy ?? "DateCreated";
  const sortOrder = sortBy === "SortName" ? "Ascending" : "Descending";
  const params = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "Movie,Series",
    SortBy: sortBy,
    SortOrder: sortOrder,
    Limit: String(limit),
    StartIndex: String(offset),
    Fields: "Overview,ProductionYear,RunTimeTicks,CommunityRating,OfficialRating,Genres,Tags,ProductionLocations,ProviderIds,DateCreated",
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
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.libraryFailed", { status: res.status })), res.status);
  const data = (await res.json()) as { Items?: MediaItem[]; TotalRecordCount?: number };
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
  session: MediaSessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<MediaItem> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.detailFailed", { status: res.status })), res.status);
  return (await res.json()) as MediaItem;
}

export async function fetchSeriesEpisodes(
  session: MediaSessionAuth,
  seriesId: string,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    UserId: session.userId,
    Fields: "Overview,RunTimeTicks,UserData,MediaSources",
  });
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Shows/${encodeURIComponent(seriesId)}/Episodes?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.episodesFailed", { status: res.status })), res.status);
  const data = (await res.json()) as { Items?: MediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function fetchSimilarItems(
  session: MediaSessionAuth,
  itemId: string,
  limit = 14,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    UserId: session.userId,
    Limit: String(limit),
    Fields: "ProductionYear,CommunityRating",
  });
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Items/${encodeURIComponent(itemId)}/Similar?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) {
    throw withHttpStatus(new Error(t("library.loadDetailFailed")), res.status);
  }
  const data = (await res.json()) as { Items?: MediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export async function searchMediaItems(
  session: MediaSessionAuth,
  query: string,
  limit = 20,
  fetcher: FetchLike = fetch,
): Promise<MediaItem[]> {
  const clean = query.trim();
  if (!clean) return [];
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    SearchTerm: clean,
    Recursive: "true",
    IncludeItemTypes: "Movie,Series,Episode",
    Limit: String(limit),
    Fields: "ProductionYear,CommunityRating,Overview,Genres,Tags,ProductionLocations,ProviderIds,DateCreated",
  });
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items?${params.toString()}`,
    { method: "GET", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.searchFailed", { status: res.status })), res.status);
  const data = (await res.json()) as { Items?: MediaItem[] };
  return Array.isArray(data?.Items) ? data.Items : [];
}

export const searchEmbyItems = searchMediaItems;

export async function setItemFavorite(
  session: MediaSessionAuth,
  itemId: string,
  favorite: boolean,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/FavoriteItems/${encodeURIComponent(itemId)}`,
    { method: favorite ? "POST" : "DELETE", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.favoriteUpdateFailed", { status: res.status })), res.status);
}

export async function setItemPlayed(
  session: MediaSessionAuth,
  itemId: string,
  played: boolean,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/PlayedItems/${encodeURIComponent(itemId)}`,
    { method: played ? "POST" : "DELETE", headers: authHeaders(session) },
  );
  if (!res.ok) throw withHttpStatus(new Error(t("emby.playedUpdateFailed", { status: res.status })), res.status);
}

export async function hideItemFromResume(
  session: MediaSessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const flavor = sessionFlavor(session);
  if (!flavor.supportsHideFromResume) {
    throw withHttpStatus(
      new Error(t("library.removeFromResumeFailed")),
      405,
    );
  }
  const baseUrl = normalizeServerUrl(session.url);
  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Users/${encodeURIComponent(session.userId)}/Items/${encodeURIComponent(itemId)}/HideFromResume?Hide=true`,
    { method: "POST", headers: authHeaders(session) },
  );
  if (res.status === 404 || res.status === 405) {
    throw withHttpStatus(
      new Error(t("emby.hideFromResumeFailed", { status: res.status })),
      res.status,
    );
  }
  if (!res.ok) {
    throw withHttpStatus(
      new Error(t("emby.hideFromResumeFailed", { status: res.status })),
      res.status,
    );
  }
}
