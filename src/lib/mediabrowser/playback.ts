import { t } from "nsh/i18n";
import { platformName } from "../platform";
import type { EventCode, Measurements } from "../diagnostics";
import { normalizeServerUrl, type FetchLike } from "./client";
import { getMediaBrowserFlavor } from "./flavors";
import type {
  MediaChapterInfo,
  MediaItem,
  MediaSessionAuth,
  MediaSource,
  MediaStream,
} from "./media";
import { resolveServerKind } from "./types";
import type { SourceIdentity, SourceItemRef } from "../../sources/catalog";

export const TICKS_PER_SECOND = 10_000_000;

export interface MediaPlaybackInfoResponse {
  MediaSources?: MediaSource[];
  PlaySessionId?: string;
}

export interface PlaybackSelection {
  sourceId?: string;
  audioIndex?: number;
  subtitleIndex?: number | "off";
  fromStart?: boolean;
  targetSource?: SourceIdentity;
}

export class PlaybackSourceUnavailableError extends Error {
  readonly mediaSourceId: string;
  readonly availableSourceIds: string[];

  constructor(mediaSourceId: string, availableSourceIds: string[], message?: string) {
    super(message ?? `Requested media source "${mediaSourceId}" is unavailable`);
    this.name = "PlaybackSourceUnavailableError";
    this.mediaSourceId = mediaSourceId;
    this.availableSourceIds = availableSourceIds;
  }
}

export interface ResolvedAudioTrack {
  embyIndex: number;
  mpvId: number;
  label: string;
  language?: string;
  codec?: string;
  isDefault: boolean;
}

export interface ResolvedSubtitleTrack {
  embyIndex: number;
  /** 1-based mpv sid for embedded tracks; null for external subtitles added via sub-add. */
  mpvId: number | null;
  label: string;
  language?: string;
  codec?: string;
  isExternal: boolean;
  isDefault: boolean;
  externalUrl?: string;
}

export interface ResolvedChapter {
  index: number;
  name: string;
  startSeconds: number;
}

export interface SkipSegment {
  kind: "intro" | "outro";
  startSeconds: number;
  endSeconds: number;
  label: string;
}

const INTRO_CHAPTER_RE = /(^|\b)(intro|opening|op\s*\d*)(\b|$)|片头|开场|オープニング/i;
const OUTRO_CHAPTER_RE = /(^|\b)(outro|ending|ed\s*\d*|credits|end credits)(\b|$)|片尾|エンディング/i;

export function extractSkipSegmentsFromChapters(
  chapters: ResolvedChapter[],
  durationSeconds: number,
): SkipSegment[] {
  if (chapters.length === 0) return [];
  const sorted = [...chapters].sort((a, b) => a.startSeconds - b.startSeconds);
  const segments: SkipSegment[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const ch = sorted[i]!;
    const nextStart = sorted[i + 1]?.startSeconds;
    const isIntro = INTRO_CHAPTER_RE.test(ch.name);
    const isOutro = !isIntro && OUTRO_CHAPTER_RE.test(ch.name);
    if (!isIntro && !isOutro) continue;

    const fallbackEnd = isIntro
      ? Math.min(ch.startSeconds + 95, durationSeconds > 0 ? durationSeconds : ch.startSeconds + 95)
      : durationSeconds > ch.startSeconds
        ? durationSeconds
        : ch.startSeconds + 95;
    const endSeconds = nextStart && nextStart > ch.startSeconds ? nextStart : fallbackEnd;
    const span = endSeconds - ch.startSeconds;
    if (span >= 10 && span <= 360) {
      segments.push({
        kind: isIntro ? "intro" : "outro",
        startSeconds: ch.startSeconds,
        endSeconds,
        label: isIntro ? t("player.skipIntro") : t("player.skipOutro"),
      });
    }
  }
  return segments;
}

export function findActiveSkipSegment(
  segments: SkipSegment[],
  positionSeconds: number,
): SkipSegment | null {
  for (const seg of segments) {
    if (positionSeconds >= seg.startSeconds && positionSeconds < seg.endSeconds - 1) {
      return seg;
    }
  }
  return null;
}

function sessionFlavor(session: MediaSessionAuth) {
  return getMediaBrowserFlavor(resolveServerKind(session));
}

function authHeaders(session: MediaSessionAuth): Record<string, string> {
  const flavor = sessionFlavor(session);
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    ...flavor.buildAuthHeaders(session.deviceId, session.deviceName, session.token),
  };
}

/** Queries Jellyfin 10.10+ native `/MediaSegments/{itemId}` API. */
async function fetchJellyfinMediaSegments(
  session: MediaSessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<SkipSegment[]> {
  try {
    const baseUrl = normalizeServerUrl(session.url);
    const res = await fetcher(
      `${baseUrl}/MediaSegments/${encodeURIComponent(itemId)}`,
      { method: "GET", headers: authHeaders(session) },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      Items?: Array<{ Type?: string; StartTicks?: number; EndTicks?: number }>;
    };
    if (!Array.isArray(data?.Items)) return [];
    const segments: SkipSegment[] = [];
    for (const item of data.Items) {
      const kind = item.Type === "Intro" ? "intro" : item.Type === "Outro" ? "outro" : null;
      if (!kind) continue;
      const startSeconds = ticksToSeconds(item.StartTicks);
      const endSeconds = ticksToSeconds(item.EndTicks);
      if (endSeconds - startSeconds >= 10) {
        segments.push({
          kind,
          startSeconds,
          endSeconds,
          label: kind === "intro" ? t("player.skipIntro") : t("player.skipOutro"),
        });
      }
    }
    return segments;
  } catch {
    return [];
  }
}

/** Best-effort Intro Skipper plugin query; returns [] when server does not expose the endpoint. */
export async function fetchIntroSkipperSegments(
  session: MediaSessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<SkipSegment[]> {
  try {
    const baseUrl = normalizeServerUrl(session.url);
    const flavor = sessionFlavor(session);
    const res = await fetcher(
      `${baseUrl}${flavor.pathPrefix}/Episode/${encodeURIComponent(itemId)}/IntroTimestamps`,
      { method: "GET", headers: authHeaders(session) },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      IntroStart?: number;
      IntroEnd?: number;
      Introduction?: { IntroStart?: number; IntroEnd?: number };
      Credits?: { IntroStart?: number; IntroEnd?: number };
    };

    const segments: SkipSegment[] = [];
    const introStart = data.Introduction?.IntroStart ?? data.IntroStart;
    const introEnd = data.Introduction?.IntroEnd ?? data.IntroEnd;
    if (
      typeof introStart === "number" &&
      typeof introEnd === "number" &&
      introEnd - introStart >= 10
    ) {
      segments.push({
        kind: "intro",
        startSeconds: introStart,
        endSeconds: introEnd,
        label: t("player.skipIntro"),
      });
    }

    const outroStart = data.Credits?.IntroStart;
    const outroEnd = data.Credits?.IntroEnd;
    if (
      typeof outroStart === "number" &&
      typeof outroEnd === "number" &&
      outroEnd - outroStart >= 10
    ) {
      segments.push({
        kind: "outro",
        startSeconds: outroStart,
        endSeconds: outroEnd,
        label: t("player.skipOutro"),
      });
    }
    return segments;
  } catch {
    return [];
  }
}

/**
 * Fetches intro/outro skip segments for the active server flavor:
 * - Jellyfin: tries native `/MediaSegments/{id}` first, then falls back to Intro Skipper plugin.
 * - Emby: queries Intro Skipper plugin directly.
 */
export async function fetchSkipSegments(
  session: MediaSessionAuth,
  itemId: string,
  fetcher: FetchLike = fetch,
): Promise<SkipSegment[]> {
  const flavor = sessionFlavor(session);
  if (flavor.supportsMediaSegments) {
    const native = await fetchJellyfinMediaSegments(session, itemId, fetcher);
    if (native.length > 0) return native;
  }
  return fetchIntroSkipperSegments(session, itemId, fetcher);
}

export function findNextEpisode(
  episodes: MediaItem[],
  currentItem: Pick<MediaItem, "Id">,
): MediaItem | null {
  if (episodes.length === 0) return null;
  const sorted = [...episodes].sort((a, b) => {
    const sa = a.ParentIndexNumber ?? 1;
    const sb = b.ParentIndexNumber ?? 1;
    if (sa !== sb) {
      if (sa === 0) return 1;
      if (sb === 0) return -1;
      return sa - sb;
    }
    return (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0);
  });
  const idx = sorted.findIndex((ep) => ep.Id === currentItem.Id);
  if (idx < 0 || idx + 1 >= sorted.length) return null;
  return sorted[idx + 1] ?? null;
}

export interface ResolvedPlaybackPlan {
  itemId: string;
  title: string;
  subtitle: string;
  mediaSourceId: string;
  playSessionId: string;
  streamUrl: string;
  headers: Record<string, string>;
  startSeconds: number;
  durationSeconds: number;
  audioTracks: ResolvedAudioTrack[];
  subtitleTracks: ResolvedSubtitleTrack[];
  initialAudioMpvId: number | null;
  initialSubtitleMpvId: string;
  initialAudioEmbyIndex: number | null;
  initialSubtitleEmbyIndex: number | null;
  externalSubtitles: Array<{
    url: string;
    title: string;
    lang: string;
    select: boolean;
    embyIndex: number;
  }>;
  chapters: ResolvedChapter[];
  sourceRef?: SourceItemRef;
  loadGeneration?: number;
  startPaused?: boolean;
}

export interface PlaybackReportPayload {
  ItemId: string;
  MediaSourceId: string;
  PlaySessionId: string;
  PositionTicks: number;
  IsPaused: boolean;
  IsMuted: boolean;
  VolumeLevel: number;
  PlayMethod: "DirectPlay";
  CanSeek: boolean;
  AudioStreamIndex?: number;
  SubtitleStreamIndex?: number;
  EventName?: string;
}

export function secondsToTicks(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.round(seconds * TICKS_PER_SECOND);
}

export function ticksToSeconds(ticks?: number): number {
  if (!ticks || !Number.isFinite(ticks) || ticks <= 0) return 0;
  return ticks / TICKS_PER_SECOND;
}

export function buildDirectPlayUrl(
  session: MediaSessionAuth,
  itemId: string,
  mediaSourceId: string,
  playSessionId?: string,
): string {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  return flavor.buildDirectPlayUrl(baseUrl, {
    itemId,
    mediaSourceId,
    deviceId: session.deviceId,
    token: session.token,
    playSessionId,
  });
}

export function buildExternalSubtitleUrl(
  session: MediaSessionAuth,
  itemId: string,
  mediaSourceId: string,
  stream: MediaStream,
): string {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  return flavor.buildExternalSubtitleUrl(baseUrl, {
    itemId,
    mediaSourceId,
    streamIndex: stream.Index,
    codec: stream.Codec,
    deliveryUrl: stream.DeliveryUrl,
    token: session.token,
  });
}

export async function fetchPlaybackInfo(
  session: MediaSessionAuth,
  itemId: string,
  options?: { mediaSourceId?: string; startTimeTicks?: number },
  fetcher: FetchLike = fetch,
): Promise<MediaPlaybackInfoResponse> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const params = new URLSearchParams({
    UserId: session.userId,
    IsPlayback: "true",
    AutoOpenLiveStream: "true",
  });
  if (options?.mediaSourceId) {
    params.set("MediaSourceId", options.mediaSourceId);
  }
  if (options?.startTimeTicks && options.startTimeTicks > 0) {
    params.set("StartTimeTicks", String(Math.round(options.startTimeTicks)));
  }

  const body = {
    DeviceProfile: {
      Name: `Nexus ${platformName} DirectPlay`,
      MaxStaticBitrate: 200_000_000,
      MaxStreamingBitrate: 200_000_000,
      DirectPlayProfiles: [
        {
          Type: "Video",
          Container: "mkv,mp4,webm,mov,ts,m2ts,avi,flv,ogv,m4v",
        },
        {
          Type: "Audio",
        },
      ],
      SubtitleProfiles: [
        { Format: "ass", Method: "External" },
        { Format: "ssa", Method: "External" },
        { Format: "srt", Method: "External" },
        { Format: "vtt", Method: "External" },
        { Format: "subrip", Method: "External" },
        { Format: "pgssub", Method: "Embed" },
        { Format: "dvdsub", Method: "Embed" },
      ],
    },
  };

  const res = await fetcher(
    `${baseUrl}${flavor.pathPrefix}/Items/${encodeURIComponent(itemId)}/PlaybackInfo?${params.toString()}`,
    {
      method: "POST",
      headers: authHeaders(session),
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    throw new PlaybackHttpError(t("emby.playbackInfoFailed", { status: res.status }), res.status);
  }
  return (await res.json()) as MediaPlaybackInfoResponse;
}

function formatTrackLabel(stream: MediaStream, fallbackPrefix: string): string {
  if (stream.DisplayTitle?.trim()) return stream.DisplayTitle.trim();
  const parts = [
    stream.Title?.trim(),
    stream.Language?.trim(),
    stream.Codec?.toUpperCase(),
    stream.ChannelLayout?.trim(),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : `${fallbackPrefix} ${stream.Index}`;
}

export function resolvePlaybackPlan(
  session: MediaSessionAuth,
  item: MediaItem,
  playbackInfo: MediaPlaybackInfoResponse | null,
  selection?: PlaybackSelection,
): ResolvedPlaybackPlan {
  const sources =
    playbackInfo?.MediaSources && playbackInfo.MediaSources.length > 0
      ? playbackInfo.MediaSources
      : (item.MediaSources ?? []);

  const requestedSourceId = selection?.sourceId;
  let chosenSource: MediaSource | undefined;
  if (requestedSourceId) {
    chosenSource = sources.find((s) => s.Id === requestedSourceId);
    if (!chosenSource) {
      throw new PlaybackSourceUnavailableError(
        requestedSourceId,
        sources.map((s) => s.Id),
      );
    }
  } else {
    chosenSource = sources[0];
  }

  const mediaSourceId = chosenSource?.Id ?? item.Id;
  const playSessionId =
    playbackInfo?.PlaySessionId?.trim() || `nexus-${item.Id}-${Date.now().toString(36)}`;

  const streams = chosenSource?.MediaStreams ?? [];
  let audioSeq = 0;
  let embeddedSubSeq = 0;

  const audioTracks: ResolvedAudioTrack[] = [];
  const subtitleTracks: ResolvedSubtitleTrack[] = [];

  for (const stream of streams) {
    if (stream.Type === "Audio") {
      audioSeq += 1;
      audioTracks.push({
        embyIndex: stream.Index,
        mpvId: audioSeq,
        label: formatTrackLabel(stream, t("player.audioTrackFallbackPrefix")),
        language: stream.Language,
        codec: stream.Codec,
        isDefault: Boolean(stream.IsDefault),
      });
    } else if (stream.Type === "Subtitle") {
      const isExternal = Boolean(stream.IsExternal);
      let mpvId: number | null = null;
      let externalUrl: string | undefined;
      if (isExternal) {
        externalUrl = buildExternalSubtitleUrl(session, item.Id, mediaSourceId, stream);
      } else {
        embeddedSubSeq += 1;
        mpvId = embeddedSubSeq;
      }
      subtitleTracks.push({
        embyIndex: stream.Index,
        mpvId,
        label: formatTrackLabel(stream, t("player.subtitleTrackFallbackPrefix")),
        language: stream.Language,
        codec: stream.Codec,
        isExternal,
        isDefault: Boolean(stream.IsDefault),
        externalUrl,
      });
    }
  }

  const chosenAudio =
    (typeof selection?.audioIndex === "number"
      ? audioTracks.find((t) => t.embyIndex === selection.audioIndex)
      : undefined) ??
    audioTracks.find((t) => t.isDefault) ??
    audioTracks[0] ??
    null;

  let chosenSub: ResolvedSubtitleTrack | null = null;
  if (selection?.subtitleIndex === "off") {
    chosenSub = null;
  } else if (typeof selection?.subtitleIndex === "number") {
    chosenSub = subtitleTracks.find((t) => t.embyIndex === selection.subtitleIndex) ?? null;
  } else {
    chosenSub = subtitleTracks.find((t) => t.isDefault) ?? subtitleTracks[0] ?? null;
  }

  const externalSubtitles = subtitleTracks
    .filter((t) => t.isExternal && t.externalUrl)
    .map((t) => ({
      url: t.externalUrl!,
      title: t.label,
      lang: t.language ?? "",
      select: chosenSub?.embyIndex === t.embyIndex,
      embyIndex: t.embyIndex,
    }));

  const initialSubtitleMpvId =
    chosenSub && !chosenSub.isExternal && chosenSub.mpvId !== null
      ? String(chosenSub.mpvId)
      : "no";

  const resumeSeconds = selection?.fromStart
    ? 0
    : ticksToSeconds(item.UserData?.PlaybackPositionTicks);

  const durationSeconds = ticksToSeconds(item.RunTimeTicks);

  const chapters: ResolvedChapter[] = (item.Chapters ?? [])
    .map((ch: MediaChapterInfo, idx: number) => ({
      index: idx,
      name: ch.Name?.trim() || t("player.chapterFallback", { number: String(idx + 1).padStart(2, "0") }),
      startSeconds: ticksToSeconds(ch.StartPositionTicks),
    }))
    .sort((a, b) => a.startSeconds - b.startSeconds);

  const epTag =
    item.Type === "Episode" && item.IndexNumber
      ? `${item.ParentIndexNumber ? `S${String(item.ParentIndexNumber).padStart(2, "0")}` : ""}E${String(item.IndexNumber).padStart(2, "0")}`
      : "";
  const title = item.SeriesName ? `${item.SeriesName}${epTag ? ` · ${epTag}` : ""}` : item.Name;
  const subtitle = item.SeriesName ? item.Name : (item.OriginalTitle ?? "");

  const flavor = sessionFlavor(session);
  const sourceRef: SourceItemRef | undefined = selection?.targetSource
    ? { ...selection.targetSource, itemId: item.Id }
    : undefined;
  return {
    itemId: item.Id,
    title,
    subtitle,
    mediaSourceId,
    playSessionId,
    streamUrl: buildDirectPlayUrl(session, item.Id, mediaSourceId, playSessionId),
    headers: flavor.buildAuthHeaders(session.deviceId, session.deviceName, session.token),
    startSeconds: resumeSeconds,
    durationSeconds,
    audioTracks,
    subtitleTracks,
    initialAudioMpvId: chosenAudio?.mpvId ?? null,
    initialSubtitleMpvId,
    initialAudioEmbyIndex: chosenAudio?.embyIndex ?? null,
    initialSubtitleEmbyIndex: chosenSub?.embyIndex ?? null,
    externalSubtitles,
    chapters,
    ...(sourceRef ? { sourceRef } : {}),
  };
}

export class PlaybackHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function reportPlaybackStart(
  session: MediaSessionAuth,
  payload: PlaybackReportPayload,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(`${baseUrl}${flavor.pathPrefix}/Sessions/Playing`, {
    method: "POST",
    headers: authHeaders(session),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new PlaybackHttpError(t("emby.playbackStartFailed", { status: res.status }), res.status);
  }
}

export async function reportPlaybackProgress(
  session: MediaSessionAuth,
  payload: PlaybackReportPayload,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(`${baseUrl}${flavor.pathPrefix}/Sessions/Playing/Progress`, {
    method: "POST",
    headers: authHeaders(session),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new PlaybackHttpError(t("emby.playbackProgressFailed", { status: res.status }), res.status);
  }
}

export async function reportPlaybackStopped(
  session: MediaSessionAuth,
  payload: Pick<PlaybackReportPayload, "ItemId" | "MediaSourceId" | "PlaySessionId" | "PositionTicks">,
  fetcher: FetchLike = fetch,
): Promise<void> {
  const baseUrl = normalizeServerUrl(session.url);
  const flavor = sessionFlavor(session);
  const res = await fetcher(`${baseUrl}${flavor.pathPrefix}/Sessions/Playing/Stopped`, {
    method: "POST",
    headers: authHeaders(session),
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new PlaybackHttpError(t("emby.playbackStopFailed", { status: res.status }), res.status);
  }
}

export interface ReporterStateSnapshot {
  positionSeconds: number;
  paused: boolean;
  muted: boolean;
  volume: number;
  audioStreamIndex?: number | null;
  subtitleStreamIndex?: number | null;
}

export interface PlaybackReporter {
  start: () => Promise<void>;
  reportEvent: (eventName: string) => Promise<void>;
  /** Synchronously tears down local timers/state without sending a final request. */
  dispose: () => void;
  /** Locally stops reporting and queues the final Stopped request after prior events. */
  stop: (snapshot?: ReporterStateSnapshot) => Promise<void>;
}

/**
 * Manages the full MediaBrowser playback reporting lifecycle:
 * - `/Sessions/Playing` on start
 * - `/Sessions/Playing/Progress` every 10s and on discrete events (pause/seek/track)
 * - `/Sessions/Playing/Stopped` once on exit
 *
 * Lifecycle requests are serialized per reporter so a delayed start cannot land
 * after stop, and dense TimeUpdate events are coalesced while one is pending.
 */
export function createPlaybackReporter(
  session: MediaSessionAuth,
  plan: Pick<ResolvedPlaybackPlan, "itemId" | "mediaSourceId" | "playSessionId">,
  getSnapshot: () => ReporterStateSnapshot,
  options?: {
    intervalMs?: number;
    fetcher?: FetchLike;
    observe?: (code: EventCode, fields: Measurements) => void;
    /** Reads the task's latest verified session/route at each queued request. */
    getSession?: () => MediaSessionAuth;
  },
): PlaybackReporter {
  const fetcher = options?.fetcher ?? fetch;
  const intervalMs = options?.intervalMs ?? 10_000;
  const resolveSession = () => options?.getSession?.() ?? session;
  let timer: ReturnType<typeof setInterval> | null = null;
  let started = false;
  let stopped = false;
  let aborted = false;
  let stopRequested = false;
  let stopPromise: Promise<void> | null = null;
  let timeUpdatePending = false;
  let queue: Promise<void> = Promise.resolve();

  const buildPayload = (
    eventName: string | undefined,
    snapshot: ReporterStateSnapshot = getSnapshot(),
  ): PlaybackReportPayload => {
    return {
      ItemId: plan.itemId,
      MediaSourceId: plan.mediaSourceId,
      PlaySessionId: plan.playSessionId,
      PositionTicks: secondsToTicks(snapshot.positionSeconds),
      IsPaused: snapshot.paused,
      IsMuted: snapshot.muted,
      VolumeLevel: Math.round(Math.min(100, Math.max(0, snapshot.volume))),
      PlayMethod: "DirectPlay",
      CanSeek: true,
      AudioStreamIndex: snapshot.audioStreamIndex ?? undefined,
      SubtitleStreamIndex: snapshot.subtitleStreamIndex ?? undefined,
      EventName: eventName,
    };
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  let issued = 0;
  let settled = 0;
  let lastAck: { time: number; position: number } | undefined;
  let failures = 0;
  let successes = 0;

  async function send(
    kind: "start" | "progress" | "stop",
    payload: PlaybackReportPayload,
  ) {
    if (aborted) return;
    const request = ++issued;
    const began = Date.now();
    const position = Math.floor(payload.PositionTicks / TICKS_PER_SECOND);
    const fields: Measurements = { request, position };
    const currentSession = resolveSession();
    let ok = false;
    try {
      if (kind === "stop") {
        const { ItemId, MediaSourceId, PlaySessionId, PositionTicks } = payload;
        await reportPlaybackStopped(
          currentSession,
          { ItemId, MediaSourceId, PlaySessionId, PositionTicks },
          fetcher,
        );
      } else if (kind === "start") {
        await reportPlaybackStart(currentSession, payload, fetcher);
      } else {
        await reportPlaybackProgress(currentSession, payload, fetcher);
      }
      ok = true;
    } catch (err) {
      if (err instanceof PlaybackHttpError) fields.http = err.status;
    }
    const now = Date.now();
    fields.ms = Math.max(0, now - began);
    const late = request < settled || (stopRequested && kind !== "stop");
    if (!late) {
      settled = request;
      if (ok) lastAck = { time: now, position };
    }
    if (lastAck) {
      fields.sinceAckMs = Math.max(0, now - lastAck.time);
      fields.confirmed = lastAck.position;
    }
    const emit = options?.observe;
    if (kind === "stop") {
      emit?.(ok ? "progress.stopped" : "progress.stop_failed", fields);
    } else if (kind === "start") {
      emit?.(ok ? "progress.start" : "progress.start_failed", fields);
    } else if (late) {
      emit?.(ok ? "progress.saved" : "progress.failed", fields);
    } else if (!ok) {
      successes = 0;
      emit?.("progress.failed", { ...fields, count: ++failures });
    } else {
      if (failures) {
        emit?.("progress.recovered", { ...fields, count: failures });
      } else {
        emit?.("progress.saved", { ...fields, count: ++successes });
      }
      failures = 0;
    }
  }

  const schedule = (
    kind: "start" | "progress" | "stop",
    eventName: string | undefined,
    payload: PlaybackReportPayload,
  ): Promise<void> =>
    enqueue(async () => {
      if (aborted) return;
      if (kind === "progress" && eventName === "TimeUpdate" && stopRequested) return;
      await send(kind, payload);
    });

  const reportProgress = (eventName: string): Promise<void> => {
    if (!started || stopped || aborted) return Promise.resolve();
    if (eventName === "TimeUpdate") {
      if (timeUpdatePending) return Promise.resolve();
      timeUpdatePending = true;
      const payload = buildPayload(eventName);
      return schedule("progress", eventName, payload).finally(() => {
        timeUpdatePending = false;
      });
    }
    return schedule("progress", eventName, buildPayload(eventName));
  };

  return {
    async start() {
      if (started || stopped || aborted) return;
      started = true;
      await schedule("start", undefined, buildPayload(undefined));
      if (stopped || aborted) return;
      timer = setInterval(() => {
        if (!stopped && !aborted) void reportProgress("TimeUpdate");
      }, intervalMs);
    },

    reportEvent(eventName: string) {
      return reportProgress(eventName);
    },

    dispose() {
      // A queued final stop must not be cancelled by a later local teardown.
      if (aborted || stopRequested) return;
      aborted = true;
      stopped = true;
      clearTimer();
    },

    stop(snapshot?: ReporterStateSnapshot) {
      if (stopPromise) return stopPromise;
      if (aborted) {
        stopPromise = Promise.resolve();
        return stopPromise;
      }
      stopped = true;
      stopRequested = true;
      clearTimer();
      if (!started) {
        stopPromise = Promise.resolve();
        return stopPromise;
      }
      const payload = buildPayload(undefined, snapshot ?? getSnapshot());
      stopPromise = schedule("stop", undefined, payload);
      return stopPromise;
    },
  };
}
