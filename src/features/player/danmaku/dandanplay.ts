import { DanmakuClient } from "nexus-native";
import type { WorkMetadata } from "../../../sources/catalog";
import type { DanmakuComment, DanmakuMode } from "./parser";

export type DanmakuErrorKind =
  | "unconfigured"
  | "auth_failed"
  | "service_error"
  | "network_error"
  | "invalid_response";

export type DanmakuResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: DanmakuErrorKind; errorCode?: number | string; message: string };

export interface DanDanPlayMatchCandidate {
  episodeId: number;
  animeId: number;
  animeTitle: string;
  episodeTitle: string;
}

export interface DanDanPlayMatchResult {
  isMatched: boolean;
  candidates: DanDanPlayMatchCandidate[];
}

export type NativeDanmakuEnvelopeKind =
  | "ok"
  | "unconfigured"
  | "auth_failed"
  | "rate_limited"
  | "network"
  | "timeout"
  | "http_error"
  | "invalid_response";

export interface NativeDanmakuEnvelope {
  ok: boolean;
  status: number;
  kind: NativeDanmakuEnvelopeKind;
  body: string | null;
  errorCode: string | null;
  message: string | null;
}

export interface DanmakuCredentialStatus {
  configured: boolean;
  source: "user" | "builtin" | "none";
  appIdPreview: string | null;
  usesFallback: boolean;
}

export interface SetDanmakuCredentialsResult {
  ok: boolean;
  usesFallback: boolean;
  error: string | null;
}

export interface SetDanmakuApiHostsResult {
  ok: boolean;
  hosts: string[];
  error: string | null;
}

export const DEFAULT_DANMAKU_API_HOST = "https://api.dandanplay.net";

export interface DanmakuTransport {
  matchEpisode(payloadJson: string): Promise<string>;
  searchEpisodes(anime: string, episode: string): Promise<string>;
  fetchComments(episodeId: number, withRelated: boolean, chConvert: number): Promise<string>;
}

const defaultNativeTransport: DanmakuTransport = {
  matchEpisode: (payloadJson) => DanmakuClient.matchEpisode(payloadJson),
  searchEpisodes: (anime, episode) => DanmakuClient.searchEpisodes(anime, episode),
  fetchComments: (episodeId, withRelated, chConvert) =>
    DanmakuClient.fetchComments(episodeId, withRelated, chConvert),
};

export function getDanmakuCredentialStatus(): DanmakuCredentialStatus {
  try {
    const parsed = JSON.parse(DanmakuClient.credentialStatus()) as Partial<DanmakuCredentialStatus>;
    if (
      parsed &&
      typeof parsed.configured === "boolean" &&
      (parsed.source === "user" || parsed.source === "builtin" || parsed.source === "none")
    ) {
      return {
        configured: parsed.configured,
        source: parsed.source,
        appIdPreview: typeof parsed.appIdPreview === "string" ? parsed.appIdPreview : null,
        usesFallback: parsed.usesFallback === true,
      };
    }
  } catch {
    // Fall through to unconfigured default.
  }
  return { configured: false, source: "none", appIdPreview: null, usesFallback: false };
}

export function setDanmakuCredentials(
  appId: string,
  appSecret: string,
): SetDanmakuCredentialsResult {
  try {
    const parsed = JSON.parse(
      DanmakuClient.setCredentials(appId, appSecret),
    ) as Partial<SetDanmakuCredentialsResult>;
    return {
      ok: parsed.ok === true,
      usesFallback: parsed.usesFallback === true,
      error: typeof parsed.error === "string" ? parsed.error : null,
    };
  } catch {
    return { ok: false, usesFallback: false, error: "Failed to save credentials" };
  }
}

export function clearDanmakuCredentials(): boolean {
  try {
    return DanmakuClient.clearCredentials();
  } catch {
    return false;
  }
}

export function getDanmakuApiHosts(): string[] {
  try {
    const parsed = JSON.parse(DanmakuClient.getApiHosts()) as unknown;
    if (Array.isArray(parsed)) {
      const hosts = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      if (hosts.length > 0) return hosts;
    }
  } catch {
    // Fall back to official host.
  }
  return [DEFAULT_DANMAKU_API_HOST];
}

export function setDanmakuApiHosts(hosts: string[]): SetDanmakuApiHostsResult {
  try {
    const parsed = JSON.parse(
      DanmakuClient.setApiHosts(JSON.stringify(hosts)),
    ) as Partial<SetDanmakuApiHostsResult>;
    const normalized = Array.isArray(parsed.hosts)
      ? parsed.hosts.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : getDanmakuApiHosts();
    return {
      ok: parsed.ok === true,
      hosts: normalized.length > 0 ? normalized : [DEFAULT_DANMAKU_API_HOST],
      error: typeof parsed.error === "string" ? parsed.error : null,
    };
  } catch {
    return {
      ok: false,
      hosts: getDanmakuApiHosts(),
      error: "Failed to save API hosts",
    };
  }
}

function mapDanDanMode(code: number): DanmakuMode | null {
  if (code === 5) return "top";
  if (code === 4) return "bottom";
  // Drop advanced positioned/script comments (mode 7/8/9+) whose payloads are raw JSON/code.
  if (Number.isFinite(code) && code >= 7) return null;
  return "scroll";
}

export function buildMatchFileName(item: WorkMetadata): string {
  if (item.Type === "Episode" && item.SeriesName) {
    const hasEp =
      typeof item.IndexNumber === "number" &&
      Number.isFinite(item.IndexNumber) &&
      item.IndexNumber >= 0;
    const hasSeason =
      typeof item.ParentIndexNumber === "number" &&
      Number.isFinite(item.ParentIndexNumber) &&
      item.ParentIndexNumber >= 0;
    const ep = hasEp ? ` E${String(item.IndexNumber).padStart(2, "0")}` : "";
    const season = hasSeason ? ` S${String(item.ParentIndexNumber).padStart(2, "0")}` : "";
    return `${item.SeriesName}${season}${ep} ${item.Name}`.trim();
  }
  return item.OriginalTitle?.trim() || item.Name;
}

export function parseNativeEnvelope(rawJson: string): DanmakuResult<string> {
  let envelope: Partial<NativeDanmakuEnvelope>;
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        kind: "invalid_response",
        message: "Invalid native response envelope",
      };
    }
    envelope = parsed as Partial<NativeDanmakuEnvelope>;
  } catch {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Invalid native response envelope",
    };
  }

  const status = typeof envelope.status === "number" ? envelope.status : 0;
  const errorCode =
    typeof envelope.errorCode === "string" && envelope.errorCode.length > 0
      ? envelope.errorCode
      : status > 0
        ? status
        : undefined;
  const message = typeof envelope.message === "string" && envelope.message.trim()
    ? envelope.message.trim()
    : undefined;

  switch (envelope.kind) {
    case "ok":
      if (envelope.ok === true && typeof envelope.body === "string") {
        return { ok: true, data: envelope.body };
      }
      return {
        ok: false,
        kind: "invalid_response",
        message: message ?? "Missing response body",
      };
    case "unconfigured":
      return {
        ok: false,
        kind: "unconfigured",
        errorCode,
        message: message ?? "DanDanPlay credentials are not configured",
      };
    case "auth_failed":
      return {
        ok: false,
        kind: "auth_failed",
        errorCode,
        message: message ?? "DanDanPlay authentication failed",
      };
    case "network":
    case "timeout":
      return {
        ok: false,
        kind: "network_error",
        errorCode,
        message: message ?? "Network request failed",
      };
    case "rate_limited":
    case "http_error":
      return {
        ok: false,
        kind: "service_error",
        errorCode,
        message: message ?? `DanDanPlay returned HTTP ${status}`,
      };
    case "invalid_response":
    default:
      return {
        ok: false,
        kind: "invalid_response",
        errorCode,
        message: message ?? "Invalid DanDanPlay response",
      };
  }
}

function parseApiJsonObject(body: string): DanmakuResult<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Invalid JSON from DanDanPlay",
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Unexpected DanDanPlay response shape",
    };
  }

  const obj = parsed as Record<string, unknown>;
  const errorCode = typeof obj.errorCode === "number" ? obj.errorCode : undefined;
  if (obj.success === false || (errorCode !== undefined && errorCode !== 0)) {
    const errorMessage =
      typeof obj.errorMessage === "string" && obj.errorMessage.trim()
        ? obj.errorMessage.trim()
        : "DanDanPlay service error";
    return {
      ok: false,
      kind: "service_error",
      errorCode,
      message: errorMessage,
    };
  }
  return { ok: true, data: obj };
}

export function parseMatchResponse(
  body: string,
  fallbackTitle = "",
): DanmakuResult<DanDanPlayMatchResult> {
  const jsonResult = parseApiJsonObject(body);
  if (!jsonResult.ok) return jsonResult;

  const data = jsonResult.data;
  if (data.matches !== undefined && !Array.isArray(data.matches)) {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Invalid matches field in DanDanPlay response",
    };
  }

  const candidates: DanDanPlayMatchCandidate[] = [];
  for (const raw of (data.matches as unknown[] | undefined) ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as {
      episodeId?: unknown;
      animeId?: unknown;
      animeTitle?: unknown;
      episodeTitle?: unknown;
    };
    if (typeof item.episodeId !== "number" || !Number.isFinite(item.episodeId) || item.episodeId <= 0) {
      continue;
    }
    candidates.push({
      episodeId: item.episodeId,
      animeId: typeof item.animeId === "number" && Number.isFinite(item.animeId) ? item.animeId : 0,
      animeTitle:
        typeof item.animeTitle === "string" && item.animeTitle.trim()
          ? item.animeTitle
          : fallbackTitle,
      episodeTitle: typeof item.episodeTitle === "string" ? item.episodeTitle : "",
    });
  }

  return {
    ok: true,
    data: {
      isMatched: data.isMatched === true && candidates.length > 0,
      candidates,
    },
  };
}

export function parseSearchResponse(
  body: string,
  fallbackTitle = "",
): DanmakuResult<DanDanPlayMatchCandidate[]> {
  const jsonResult = parseApiJsonObject(body);
  if (!jsonResult.ok) return jsonResult;

  const data = jsonResult.data;
  if (data.animes !== undefined && !Array.isArray(data.animes)) {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Invalid animes field in DanDanPlay response",
    };
  }

  const out: DanDanPlayMatchCandidate[] = [];
  for (const rawAnime of (data.animes as unknown[] | undefined) ?? []) {
    if (!rawAnime || typeof rawAnime !== "object") continue;
    const anime = rawAnime as {
      animeId?: unknown;
      animeTitle?: unknown;
      episodes?: unknown;
    };
    const animeId =
      typeof anime.animeId === "number" && Number.isFinite(anime.animeId) ? anime.animeId : 0;
    const animeTitle =
      typeof anime.animeTitle === "string" && anime.animeTitle.trim()
        ? anime.animeTitle
        : fallbackTitle;
    if (!Array.isArray(anime.episodes)) continue;
    for (const rawEp of anime.episodes) {
      if (!rawEp || typeof rawEp !== "object") continue;
      const ep = rawEp as { episodeId?: unknown; episodeTitle?: unknown };
      if (typeof ep.episodeId !== "number" || !Number.isFinite(ep.episodeId) || ep.episodeId <= 0) {
        continue;
      }
      out.push({
        episodeId: ep.episodeId,
        animeId,
        animeTitle,
        episodeTitle: typeof ep.episodeTitle === "string" ? ep.episodeTitle : "",
      });
    }
  }
  return { ok: true, data: out };
}

export function parseCommentsResponse(
  body: string,
  offsetSeconds = 0,
): DanmakuResult<DanmakuComment[]> {
  const jsonResult = parseApiJsonObject(body);
  if (!jsonResult.ok) return jsonResult;

  const data = jsonResult.data;
  if (data.comments !== undefined && !Array.isArray(data.comments)) {
    return {
      ok: false,
      kind: "invalid_response",
      message: "Invalid comments field in DanDanPlay response",
    };
  }

  const seenCids = new Set<number>();
  const out: DanmakuComment[] = [];
  for (const rawRow of (data.comments as unknown[] | undefined) ?? []) {
    if (!rawRow || typeof rawRow !== "object") continue;
    const row = rawRow as { cid?: unknown; p?: unknown; m?: unknown };
    const text =
      typeof row.m === "string" ? row.m.replace(/[\r\n]+/g, " ").trim() : "";
    if (!text || typeof row.p !== "string") continue;

    let cid: number | undefined;
    if (typeof row.cid === "number" && Number.isFinite(row.cid)) {
      if (seenCids.has(row.cid)) continue;
      seenCids.add(row.cid);
      cid = row.cid;
    }

    const parts = row.p.split(",");
    const time = Number(parts[0]) + offsetSeconds;
    if (!Number.isFinite(time) || time < 0) continue;
    const modeCode = Number(parts[1] ?? 1);
    const mode = mapDanDanMode(modeCode);
    if (!mode) continue;
    const color = Number(parts[2] ?? 0xffffff);
    const comment: DanmakuComment = {
      time,
      mode,
      color: Number.isFinite(color) ? color & 0xffffff : 0xffffff,
      fontSize: 24,
      text,
    };
    if (cid !== undefined) {
      comment.cid = cid;
    }
    out.push(comment);
  }
  out.sort((a, b) => a.time - b.time || (a.cid ?? 0) - (b.cid ?? 0));
  return { ok: true, data: out };
}

async function invokeTransport(call: () => Promise<string>): Promise<DanmakuResult<string>> {
  let rawEnvelope: string;
  try {
    rawEnvelope = await call();
  } catch {
    return {
      ok: false,
      kind: "network_error",
      message: "DanDanPlay transport call failed",
    };
  }
  return parseNativeEnvelope(rawEnvelope);
}

/** Matches a work by metadata (title + episode + duration) via DanDanPlay `/api/v2/match`. */
export async function matchDanDanPlayEpisodeDetailed(
  item: WorkMetadata,
  durationSeconds: number,
  transport: DanmakuTransport = defaultNativeTransport,
): Promise<DanmakuResult<DanDanPlayMatchResult>> {
  const fileName = buildMatchFileName(item);
  if (!fileName) {
    return { ok: true, data: { isMatched: false, candidates: [] } };
  }
  const payload = JSON.stringify({
    fileName,
    fileHash: "00000000000000000000000000000000",
    fileSize: 0,
    videoDuration: Math.max(0, Math.round(durationSeconds)),
    matchMode: "fileNameOnly",
  });
  const env = await invokeTransport(() => transport.matchEpisode(payload));
  if (!env.ok) return env;
  return parseMatchResponse(env.data, fileName);
}

/** Searches DanDanPlay episodes by anime keyword for manual re-binding. */
export async function searchDanDanPlayEpisodesDetailed(
  animeQuery: string,
  episodeNumber?: number,
  transport: DanmakuTransport = defaultNativeTransport,
): Promise<DanmakuResult<DanDanPlayMatchCandidate[]>> {
  const trimmed = animeQuery.trim();
  if (!trimmed) {
    return { ok: true, data: [] };
  }
  const episode =
    typeof episodeNumber === "number" && Number.isFinite(episodeNumber) && episodeNumber > 0
      ? String(episodeNumber)
      : "";
  const env = await invokeTransport(() => transport.searchEpisodes(trimmed, episode));
  if (!env.ok) return env;
  return parseSearchResponse(env.data, trimmed);
}

/** Fetches comments for a DanDanPlay episodeId (`withRelated=true` by default). */
export async function fetchDanDanPlayCommentsDetailed(
  episodeId: number,
  options: { offsetSeconds?: number; withRelated?: boolean; chConvert?: number } = {},
  transport: DanmakuTransport = defaultNativeTransport,
): Promise<DanmakuResult<DanmakuComment[]>> {
  if (!Number.isFinite(episodeId) || episodeId <= 0) {
    return { ok: false, kind: "invalid_response", message: "Invalid episodeId" };
  }
  const withRelated = options.withRelated ?? true;
  const chConvert = options.chConvert ?? 0;
  const offsetSeconds = options.offsetSeconds ?? 0;
  const env = await invokeTransport(() =>
    transport.fetchComments(episodeId, withRelated, chConvert),
  );
  if (!env.ok) return env;
  return parseCommentsResponse(env.data, offsetSeconds);
}
