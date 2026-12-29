import type { MediaItem, MediaSource, MediaStream } from "../../lib/mediabrowser/media";
import { sourceItemKey, type SourceIdentity, type SourceItemRef } from "../../sources/catalog";

export type VersionSelectionMode = "balanced" | "quality" | "audio" | "ask";

export const VERSION_SELECTION_MODES: readonly VersionSelectionMode[] = [
  "balanced",
  "quality",
  "audio",
  "ask",
] as const;

export function isVersionSelectionMode(value: unknown): value is VersionSelectionMode {
  return (
    value === "balanced" ||
    value === "quality" ||
    value === "audio" ||
    value === "ask"
  );
}

export const DEFAULT_BANDWIDTH_HEADROOM = 1.3;
export const DEFAULT_THROUGHPUT_MAX_AGE_MS = 30 * 60 * 1000;

export type BandwidthStatus = "sufficient" | "risk" | "unknown";

export interface ThroughputSample {
  mbps: number;
  sampledAt: number;
}

export interface VersionHardConstraints {
  requiredAudioLanguage?: string;
  requiredSubtitleLanguage?: string;
  requireDirectPlay?: boolean;
  maxBitrateMbps?: number;
  minHeight?: number;
}

export interface VersionVideoInfo {
  width?: number;
  height?: number;
  codec?: string;
  videoRange?: string;
  bitDepth?: number;
  frameRate?: number;
  dolbyVisionProfile?: string;
}

export interface VersionAudioTrack {
  index: number;
  label: string;
  language?: string;
  codec?: string;
  channels?: number;
  isDefault?: boolean;
}

export interface VersionSubtitleTrack {
  index: number;
  label: string;
  language?: string;
  codec?: string;
  isExternal?: boolean;
  isDefault?: boolean;
}

export interface VersionCandidate {
  key: string;
  source: SourceIdentity;
  itemId: string;
  mediaSourceId: string;
  label: string;
  container?: string;
  sizeBytes?: number;
  totalBitrateMbps?: number;
  video?: VersionVideoInfo;
  audioTracks: VersionAudioTrack[];
  subtitleTracks: VersionSubtitleTrack[];
  directPlayFeasible: "yes" | "convert" | "unknown";
  missingInfo: string[];
  runtimeSeconds?: number;
  resumeSeconds?: number;
  lastPlayedDate?: string;
  available: boolean;
}

export interface PinnedVersionSelection {
  sourceId: string;
  userId: string;
  serverKind: "emby" | "jellyfin";
  itemId: string;
  mediaSourceId: string;
  seriesPinned?: boolean;
  updatedAt: number;
}

export interface LastPlayedVersionSelection {
  sourceId: string;
  userId: string;
  itemId: string;
  mediaSourceId: string;
  audioIndex?: number;
  subtitleIndex?: number | "off";
  updatedAt: number;
}

export interface EvaluatedCandidate {
  candidate: VersionCandidate;
  bandwidthStatus: BandwidthStatus;
  constraintFailures: string[];
  eligible: boolean;
  reasonTags: string[];
  recommendedAudioIndex?: number;
  recommendedSubtitleIndex?: number | "off";
}

export type VersionSelectionOrigin =
  | "explicit"
  | "resume-last-played"
  | "pinned"
  | "recommended"
  | "none";

export interface VersionDecisionOptions {
  mode: VersionSelectionMode;
  intent: "resume" | "fromStart";
  constraints?: VersionHardConstraints;
  explicitKey?: string | null;
  pinnedRef?: PinnedVersionSelection | null;
  lastPlayedRef?: LastPlayedVersionSelection | null;
  sourceOrder?: string[];
  throughputMbpsBySource?: Record<string, ThroughputSample>;
  now?: number;
  maxSampleAgeMs?: number;
  bandwidthHeadroom?: number;
}

export interface VersionDecisionResult {
  status: "selected" | "conflict" | "empty";
  selected: EvaluatedCandidate | null;
  candidates: EvaluatedCandidate[];
  conflicts: string[];
  shouldPromptCompare: boolean;
  selectionOrigin: VersionSelectionOrigin;
}

const TICKS_PER_SECOND = 10_000_000;

export function versionCandidateKey(
  ref: Pick<SourceItemRef, "sourceId" | "userId" | "itemId">,
  mediaSourceId: string,
): string {
  return `${sourceItemKey(ref)}:${mediaSourceId}`;
}

type ExtendedMediaStream = MediaStream & {
  DvProfile?: number | string;
  VideoRangeType?: string;
};

type ExtendedMediaSource = MediaSource & {
  SupportsDirectPlay?: boolean;
  SupportsDirectStream?: boolean;
};

/**
 * Extracts an explicit Dolby Vision profile when present in stream metadata.
 * NEVER infers Dolby Vision profile from HEVC/H.265 codec tags alone.
 */
function extractExplicitDolbyVisionProfile(stream: ExtendedMediaStream): string | undefined {
  if (typeof stream.DvProfile === "number" && Number.isFinite(stream.DvProfile)) {
    return `Profile ${stream.DvProfile}`;
  }
  if (typeof stream.DvProfile === "string" && stream.DvProfile.trim()) {
    return stream.DvProfile.trim();
  }
  const fields = [stream.VideoRangeType, stream.VideoRange, stream.DisplayTitle, stream.Title]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
  if (!fields) return undefined;
  const hasExplicitDv = /\b(?:dolby\s*vision|dovi|dv)\b/i.test(fields);
  if (!hasExplicitDv) return undefined;
  const profileMatch = fields.match(/\b(?:profile|p)\s*([4578](?:\.\d+)?)\b/i);
  if (profileMatch?.[1]) {
    return `Profile ${profileMatch[1]}`;
  }
  return undefined;
}

function resolveDirectPlayFeasibility(
  ms: ExtendedMediaSource,
  videoStream?: MediaStream,
): "yes" | "convert" | "unknown" {
  if (ms.SupportsDirectPlay === false) return "convert";
  if (ms.SupportsDirectPlay === true) return "yes";
  if (videoStream?.Codec || ms.Container) return "yes";
  return "unknown";
}

function resolveTotalBitrateMbps(ms: MediaSource, streams: MediaStream[]): number | undefined {
  if (typeof ms.Bitrate === "number" && Number.isFinite(ms.Bitrate) && ms.Bitrate > 0) {
    return ms.Bitrate / 1_000_000;
  }
  const videoBitrate = streams.find((s) => s.Type === "Video")?.BitRate;
  const audioBitrate = streams.find((s) => s.Type === "Audio" && s.IsDefault)?.BitRate
    ?? streams.find((s) => s.Type === "Audio")?.BitRate;
  const sum = (videoBitrate ?? 0) + (audioBitrate ?? 0);
  if (Number.isFinite(sum) && sum > 0) {
    return sum / 1_000_000;
  }
  return undefined;
}

export function buildCandidatesFromItem(
  source: SourceIdentity,
  item: MediaItem,
): VersionCandidate[] {
  const mediaSources = (item.MediaSources ?? []) as ExtendedMediaSource[];
  const runtimeSeconds =
    typeof item.RunTimeTicks === "number" && item.RunTimeTicks > 0
      ? item.RunTimeTicks / TICKS_PER_SECOND
      : undefined;
  const resumeSeconds =
    typeof item.UserData?.PlaybackPositionTicks === "number" &&
    item.UserData.PlaybackPositionTicks > 0
      ? item.UserData.PlaybackPositionTicks / TICKS_PER_SECOND
      : undefined;
  const lastPlayedDate = item.UserData?.LastPlayedDate;

  return mediaSources.map((ms) => {
    const streams = ms.MediaStreams ?? [];
    const videoStream = streams.find((s) => s.Type === "Video") as ExtendedMediaStream | undefined;
    const audioStreams = streams.filter((s) => s.Type === "Audio");
    const subStreams = streams.filter((s) => s.Type === "Subtitle");
    const totalBitrateMbps = resolveTotalBitrateMbps(ms, streams);
    const missingInfo: string[] = [];

    if (!videoStream) missingInfo.push("video");
    if (totalBitrateMbps === undefined) missingInfo.push("bitrate");
    if (audioStreams.length === 0) missingInfo.push("audio");
    if (runtimeSeconds === undefined) missingInfo.push("runtime");

    const dvProfile = videoStream ? extractExplicitDolbyVisionProfile(videoStream) : undefined;
    const video: VersionVideoInfo | undefined = videoStream
      ? {
          width: videoStream.Width,
          height: videoStream.Height,
          codec: videoStream.Codec,
          videoRange: videoStream.VideoRangeType ?? videoStream.VideoRange,
          bitDepth: videoStream.BitDepth,
          frameRate: videoStream.AverageFrameRate,
          ...(dvProfile ? { dolbyVisionProfile: dvProfile } : {}),
        }
      : undefined;

    const audioTracks: VersionAudioTrack[] = audioStreams.map((a) => ({
      index: a.Index,
      label: a.DisplayTitle ?? a.Title ?? a.Language ?? `Audio ${a.Index}`,
      language: a.Language,
      codec: a.Codec,
      channels: a.Channels,
      isDefault: a.IsDefault,
    }));

    const subtitleTracks: VersionSubtitleTrack[] = subStreams.map((s) => ({
      index: s.Index,
      label: s.DisplayTitle ?? s.Title ?? s.Language ?? `Subtitle ${s.Index}`,
      language: s.Language,
      codec: s.Codec,
      isExternal: s.IsExternal,
      isDefault: s.IsDefault,
    }));

    return {
      key: versionCandidateKey({ ...source, itemId: item.Id }, ms.Id),
      source,
      itemId: item.Id,
      mediaSourceId: ms.Id,
      label: ms.Name?.trim() || ms.Container?.toUpperCase() || ms.Id,
      container: ms.Container,
      sizeBytes: ms.Size,
      totalBitrateMbps,
      video,
      audioTracks,
      subtitleTracks,
      directPlayFeasible: resolveDirectPlayFeasibility(ms, videoStream),
      missingInfo,
      runtimeSeconds,
      resumeSeconds,
      lastPlayedDate,
      available: true,
    };
  });
}

export function evaluateBandwidthStatus(
  totalBitrateMbps: number | undefined,
  sample: ThroughputSample | undefined,
  options?: {
    headroom?: number;
    now?: number;
    maxSampleAgeMs?: number;
  },
): BandwidthStatus {
  if (
    totalBitrateMbps === undefined ||
    !Number.isFinite(totalBitrateMbps) ||
    totalBitrateMbps <= 0
  ) {
    return "unknown";
  }
  if (
    !sample ||
    !Number.isFinite(sample.mbps) ||
    sample.mbps <= 0 ||
    !Number.isFinite(sample.sampledAt)
  ) {
    return "unknown";
  }
  const now = options?.now ?? Date.now();
  const maxAgeMs = options?.maxSampleAgeMs ?? DEFAULT_THROUGHPUT_MAX_AGE_MS;
  if (now - sample.sampledAt > maxAgeMs || sample.sampledAt > now + 60_000) {
    return "unknown";
  }
  const headroom = options?.headroom ?? DEFAULT_BANDWIDTH_HEADROOM;
  return totalBitrateMbps * headroom <= sample.mbps ? "sufficient" : "risk";
}

const LANGUAGE_ALIASES: Record<string, readonly string[]> = {
  zh: [
    "zh",
    "zho",
    "chi",
    "cmn",
    "yue",
    "chs",
    "cht",
    "sc",
    "tc",
    "chinese",
    "mandarin",
    "cantonese",
    "中文",
    "国语",
    "普通话",
    "粤语",
    "简体",
    "繁体",
  ],
  en: ["en", "eng", "english", "英语", "英文"],
  ja: ["ja", "jpn", "jp", "japanese", "日语", "日文"],
  ko: ["ko", "kor", "kr", "korean", "韩语", "韩文"],
  fr: ["fr", "fra", "fre", "french", "法语"],
  de: ["de", "deu", "ger", "german", "德语"],
  es: ["es", "spa", "spanish", "西班牙语"],
};

function canonicalLanguageGroup(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (!lower) return "";
  const primary = lower.split(/[-_]/)[0] ?? lower;
  for (const [canon, aliases] of Object.entries(LANGUAGE_ALIASES)) {
    if (aliases.includes(lower) || aliases.includes(primary)) {
      return canon;
    }
  }
  return primary;
}

function trackMatchesLanguage(
  track: { language?: string; label?: string },
  required: string,
): boolean {
  const reqNorm = required.trim().toLowerCase();
  if (!reqNorm) return true;
  const reqCanon = canonicalLanguageGroup(reqNorm);
  const aliases = LANGUAGE_ALIASES[reqCanon] ?? [reqNorm];

  if (track.language) {
    const trackLang = track.language.trim().toLowerCase();
    if (
      trackLang === reqNorm ||
      trackLang.startsWith(`${reqNorm}-`) ||
      trackLang.startsWith(`${reqNorm}_`) ||
      canonicalLanguageGroup(trackLang) === reqCanon
    ) {
      return true;
    }
  }

  if (track.label) {
    const labelLower = track.label.toLowerCase();
    for (const alias of aliases) {
      if (alias.length <= 2) {
        if (new RegExp(`(?:^|[^a-z])${alias}(?:$|[^a-z])`, "i").test(labelLower)) {
          return true;
        }
      } else if (labelLower.includes(alias)) {
        return true;
      }
    }
  }

  return false;
}

function evaluateConstraints(
  candidate: VersionCandidate,
  constraints?: VersionHardConstraints,
): string[] {
  const failures: string[] = [];
  if (!candidate.available) {
    failures.push("unavailable");
  }
  if (!constraints) return failures;

  if (constraints.requireDirectPlay && candidate.directPlayFeasible !== "yes") {
    failures.push("directPlayRequired");
  }
  if (
    typeof constraints.minHeight === "number" &&
    Number.isFinite(constraints.minHeight) &&
    constraints.minHeight > 0
  ) {
    const h = candidate.video?.height ?? 0;
    if (h < constraints.minHeight) {
      failures.push(`minHeight:${constraints.minHeight}`);
    }
  }
  if (
    typeof constraints.maxBitrateMbps === "number" &&
    Number.isFinite(constraints.maxBitrateMbps) &&
    constraints.maxBitrateMbps > 0
  ) {
    if (
      candidate.totalBitrateMbps === undefined ||
      candidate.totalBitrateMbps > constraints.maxBitrateMbps
    ) {
      failures.push(`maxBitrate:${constraints.maxBitrateMbps}`);
    }
  }
  if (constraints.requiredAudioLanguage?.trim()) {
    const req = constraints.requiredAudioLanguage.trim();
    const matched = candidate.audioTracks.some((t) => trackMatchesLanguage(t, req));
    if (!matched) {
      failures.push(`audioLanguage:${req}`);
    }
  }
  if (constraints.requiredSubtitleLanguage?.trim()) {
    const req = constraints.requiredSubtitleLanguage.trim();
    const matched = candidate.subtitleTracks.some((t) => trackMatchesLanguage(t, req));
    if (!matched) {
      failures.push(`subtitleLanguage:${req}`);
    }
  }
  return failures;
}

function videoQualityScore(candidate: VersionCandidate): number {
  const v = candidate.video;
  if (!v) return 0;

  let score = 0;
  const height = v.height ?? 0;
  if (height >= 2000) score += 4000;
  else if (height >= 1400) score += 3000;
  else if (height >= 1000) score += 2000;
  else if (height >= 700) score += 1000;
  else if (height > 0) score += height;

  const range = (v.videoRange ?? "").toLowerCase();
  if (v.dolbyVisionProfile || range.includes("dolby") || range.includes("dovi")) {
    score += 400;
  } else if (range.includes("hdr10+") || range.includes("hdr10plus")) {
    score += 360;
  } else if (range.includes("hdr") || range.includes("hlg") || range.includes("pq")) {
    score += 300;
  }

  if ((v.bitDepth ?? 0) >= 10) {
    score += 100;
  }

  const codec = (v.codec ?? "").toLowerCase();
  if (codec === "av1") score += 90;
  else if (codec === "hevc" || codec === "h265") score += 80;
  else if (codec === "vp9") score += 60;
  else if (codec === "h264" || codec === "avc") score += 40;

  if (candidate.totalBitrateMbps && Number.isFinite(candidate.totalBitrateMbps)) {
    score += Math.min(200, candidate.totalBitrateMbps);
  }
  return score;
}

function audioTrackScore(track: VersionAudioTrack): number {
  const codec = (track.codec ?? "").toLowerCase();
  const label = track.label.toLowerCase();
  let score = 0;

  if (
    codec.includes("truehd") ||
    label.includes("truehd") ||
    label.includes("atmos") ||
    codec.includes("dts-hd") ||
    codec.includes("dtshd") ||
    label.includes("dts-hd") ||
    label.includes("dts:x")
  ) {
    score += 500;
  } else if (codec.includes("flac") || codec.includes("pcm") || codec.includes("alac")) {
    score += 450;
  } else if (codec.includes("eac3") || codec.includes("e-ac-3") || label.includes("e-ac-3")) {
    score += 320;
  } else if (codec.includes("dts") || codec.includes("ac3")) {
    score += 260;
  } else if (codec.includes("opus") || codec.includes("aac")) {
    score += 180;
  } else if (codec) {
    score += 100;
  }

  const channels = track.channels ?? 0;
  if (channels >= 8) score += 160;
  else if (channels >= 6) score += 120;
  else if (channels >= 2) score += 40;

  return score;
}

function bestAudioScore(candidate: VersionCandidate): number {
  if (candidate.audioTracks.length === 0) return 0;
  let best = 0;
  for (const track of candidate.audioTracks) {
    const s = audioTrackScore(track);
    if (s > best) best = s;
  }
  return best;
}

function directPlayRank(status: VersionCandidate["directPlayFeasible"]): number {
  if (status === "yes") return 2;
  if (status === "unknown") return 1;
  return 0;
}

function bandwidthRank(status: BandwidthStatus): number {
  if (status === "sufficient") return 2;
  if (status === "unknown") return 1;
  return 0;
}

function sourceOrderIndex(sourceId: string, sourceOrder?: string[]): number {
  if (!sourceOrder || sourceOrder.length === 0) return Number.MAX_SAFE_INTEGER;
  const idx = sourceOrder.indexOf(sourceId);
  return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
}

function compareEvaluated(
  a: EvaluatedCandidate,
  b: EvaluatedCandidate,
  mode: VersionSelectionMode,
  sourceOrder?: string[],
): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;

  const dpDiff = directPlayRank(b.candidate.directPlayFeasible) - directPlayRank(a.candidate.directPlayFeasible);
  const bwDiff = bandwidthRank(b.bandwidthStatus) - bandwidthRank(a.bandwidthStatus);
  const vDiff = videoQualityScore(b.candidate) - videoQualityScore(a.candidate);
  const aDiff = bestAudioScore(b.candidate) - bestAudioScore(a.candidate);

  if (mode === "quality") {
    if (vDiff !== 0) return vDiff;
    if (dpDiff !== 0) return dpDiff;
    if (aDiff !== 0) return aDiff;
    if (bwDiff !== 0) return bwDiff;
  } else if (mode === "audio") {
    if (aDiff !== 0) return aDiff;
    if (dpDiff !== 0) return dpDiff;
    if (vDiff !== 0) return vDiff;
    if (bwDiff !== 0) return bwDiff;
  } else {
    // "balanced" and "ask"
    if (dpDiff !== 0) return dpDiff;
    if (bwDiff !== 0) return bwDiff;
    if (vDiff !== 0) return vDiff;
    if (aDiff !== 0) return aDiff;
  }

  const orderDiff =
    sourceOrderIndex(a.candidate.source.sourceId, sourceOrder) -
    sourceOrderIndex(b.candidate.source.sourceId, sourceOrder);
  if (orderDiff !== 0) return orderDiff;

  return a.candidate.key.localeCompare(b.candidate.key);
}

function matchesSelectionRef(
  candidate: VersionCandidate,
  ref: { sourceId: string; userId: string; itemId: string; mediaSourceId: string } | null | undefined,
): boolean {
  if (!ref) return false;
  return (
    candidate.source.sourceId === ref.sourceId &&
    candidate.source.userId === ref.userId &&
    candidate.itemId === ref.itemId &&
    candidate.mediaSourceId === ref.mediaSourceId
  );
}

function pickRecommendedAudioIndex(
  candidate: VersionCandidate,
  constraints?: VersionHardConstraints,
  lastPlayedRef?: LastPlayedVersionSelection | null,
): number | undefined {
  if (candidate.audioTracks.length === 0) return undefined;
  if (
    lastPlayedRef &&
    matchesSelectionRef(candidate, lastPlayedRef) &&
    typeof lastPlayedRef.audioIndex === "number" &&
    candidate.audioTracks.some((t) => t.index === lastPlayedRef.audioIndex)
  ) {
    return lastPlayedRef.audioIndex;
  }
  if (constraints?.requiredAudioLanguage?.trim()) {
    const req = constraints.requiredAudioLanguage.trim();
    const matched = candidate.audioTracks.find((t) => trackMatchesLanguage(t, req));
    if (matched) return matched.index;
  }
  const def = candidate.audioTracks.find((t) => t.isDefault);
  return def?.index ?? candidate.audioTracks[0]?.index;
}

function pickRecommendedSubtitleIndex(
  candidate: VersionCandidate,
  constraints?: VersionHardConstraints,
  lastPlayedRef?: LastPlayedVersionSelection | null,
): number | "off" | undefined {
  if (
    lastPlayedRef &&
    matchesSelectionRef(candidate, lastPlayedRef) &&
    lastPlayedRef.subtitleIndex !== undefined
  ) {
    if (lastPlayedRef.subtitleIndex === "off") return "off";
    if (candidate.subtitleTracks.some((t) => t.index === lastPlayedRef.subtitleIndex)) {
      return lastPlayedRef.subtitleIndex;
    }
  }
  if (constraints?.requiredSubtitleLanguage?.trim()) {
    const req = constraints.requiredSubtitleLanguage.trim();
    const matched = candidate.subtitleTracks.find((t) => trackMatchesLanguage(t, req));
    if (matched) return matched.index;
  }
  const def = candidate.subtitleTracks.find((t) => t.isDefault);
  return def?.index ?? candidate.subtitleTracks[0]?.index ?? "off";
}

export function evaluateVersionDecision(
  candidates: VersionCandidate[],
  options: VersionDecisionOptions,
): VersionDecisionResult {
  if (candidates.length === 0) {
    return {
      status: "empty",
      selected: null,
      candidates: [],
      conflicts: [],
      shouldPromptCompare: false,
      selectionOrigin: "none",
    };
  }

  const evaluated: EvaluatedCandidate[] = candidates.map((candidate) => {
    const sample = options.throughputMbpsBySource?.[candidate.source.sourceId];
    const bandwidthStatus = evaluateBandwidthStatus(candidate.totalBitrateMbps, sample, {
      headroom: options.bandwidthHeadroom,
      now: options.now,
      maxSampleAgeMs: options.maxSampleAgeMs,
    });
    const constraintFailures = evaluateConstraints(candidate, options.constraints);
    const eligible = candidate.available && constraintFailures.length === 0;
    const reasonTags: string[] = [];

    if (candidate.directPlayFeasible === "yes") reasonTags.push("direct-play");
    else if (candidate.directPlayFeasible === "convert") reasonTags.push("transcode");
    if (bandwidthStatus === "sufficient") reasonTags.push("bandwidth-sufficient");
    else if (bandwidthStatus === "risk") reasonTags.push("bandwidth-risk");
    else reasonTags.push("bandwidth-unknown");

    if (candidate.video?.dolbyVisionProfile) reasonTags.push("dolby-vision");
    else if (candidate.video?.videoRange && /hdr|hlg|pq/i.test(candidate.video.videoRange)) {
      reasonTags.push("hdr");
    }

    return {
      candidate,
      bandwidthStatus,
      constraintFailures,
      eligible,
      reasonTags,
      recommendedAudioIndex: pickRecommendedAudioIndex(
        candidate,
        options.constraints,
        options.lastPlayedRef,
      ),
      recommendedSubtitleIndex: pickRecommendedSubtitleIndex(
        candidate,
        options.constraints,
        options.lastPlayedRef,
      ),
    };
  });

  evaluated.sort((a, b) => compareEvaluated(a, b, options.mode, options.sourceOrder));
  const eligibleList = evaluated.filter((e) => e.eligible);

  if (eligibleList.length === 0) {
    const conflicts = Array.from(
      new Set(evaluated.flatMap((e) => e.constraintFailures)),
    );
    return {
      status: "conflict",
      selected: null,
      candidates: evaluated,
      conflicts,
      shouldPromptCompare: false,
      selectionOrigin: "none",
    };
  }

  // Priority 1: Explicit user selection always wins when available & eligible
  if (options.explicitKey) {
    const explicit = eligibleList.find((e) => e.candidate.key === options.explicitKey);
    if (explicit) {
      return {
        status: "selected",
        selected: explicit,
        candidates: evaluated,
        conflicts: [],
        shouldPromptCompare: false,
        selectionOrigin: "explicit",
      };
    }
  }

  // Priority 2: Intent-specific persistence (resume -> lastPlayedRef; fromStart -> pinnedRef)
  if (options.intent === "resume" && options.lastPlayedRef) {
    const lastPlayed = eligibleList.find((e) =>
      matchesSelectionRef(e.candidate, options.lastPlayedRef),
    );
    if (lastPlayed) {
      return {
        status: "selected",
        selected: lastPlayed,
        candidates: evaluated,
        conflicts: [],
        shouldPromptCompare: false,
        selectionOrigin: "resume-last-played",
      };
    }
  }

  if (options.pinnedRef) {
    const pinned = eligibleList.find((e) =>
      matchesSelectionRef(e.candidate, options.pinnedRef),
    );
    if (pinned) {
      return {
        status: "selected",
        selected: pinned,
        candidates: evaluated,
        conflicts: [],
        shouldPromptCompare: false,
        selectionOrigin: "pinned",
      };
    }
  }

  // Priority 3: Mode-ranked recommendation
  const recommended = eligibleList[0]!;
  return {
    status: "selected",
    selected: recommended,
    candidates: evaluated,
    conflicts: [],
    shouldPromptCompare: options.mode === "ask" && eligibleList.length > 1,
    selectionOrigin: "recommended",
  };
}

// ---------------------------------------------------------------------------
// Episode Union Engine
// ---------------------------------------------------------------------------

export interface SourceEpisodesBundle {
  source: SourceIdentity;
  episodes: MediaItem[];
}

export interface EpisodeScopeFilter {
  mode: "all" | "server";
  sourceId?: string;
  userId?: string;
}

export interface UnifiedEpisodeCandidate {
  source: SourceIdentity;
  item: MediaItem;
}

export interface UnifiedEpisode {
  key: string;
  season: number | null;
  episode: number | null;
  isSpecial: boolean;
  title: string;
  candidatesBySource: UnifiedEpisodeCandidate[];
  missingInScope: boolean;
}

export function mergeSeriesEpisodesUnion(
  sourcesEpisodes: SourceEpisodesBundle[],
  scopeFilter?: EpisodeScopeFilter,
): UnifiedEpisode[] {
  const map = new Map<string, UnifiedEpisode>();
  const seenItemKeys = new Map<string, Set<string>>();

  for (const bundle of sourcesEpisodes) {
    for (const item of bundle.episodes) {
      const hasSeason =
        typeof item.ParentIndexNumber === "number" && Number.isFinite(item.ParentIndexNumber);
      const hasEpisode =
        typeof item.IndexNumber === "number" && Number.isFinite(item.IndexNumber);
      const season = hasSeason ? item.ParentIndexNumber! : null;
      const episode = hasEpisode ? item.IndexNumber! : null;
      const isSpecial = season === 0;
      const itemKey = sourceItemKey({
        sourceId: bundle.source.sourceId,
        userId: bundle.source.userId,
        itemId: item.Id,
      });
      const unionKey =
        season !== null && episode !== null
          ? `s${season}e${episode}`
          : `unnumbered:${itemKey}`;

      let entry = map.get(unionKey);
      if (!entry) {
        entry = {
          key: unionKey,
          season,
          episode,
          isSpecial,
          title: item.Name,
          candidatesBySource: [],
          missingInScope: false,
        };
        map.set(unionKey, entry);
        seenItemKeys.set(unionKey, new Set());
      }

      const seen = seenItemKeys.get(unionKey)!;
      if (!seen.has(itemKey)) {
        seen.add(itemKey);
        entry.candidatesBySource.push({ source: bundle.source, item });
      }
    }
  }

  const result = Array.from(map.values());

  if (scopeFilter?.mode === "server" && scopeFilter.sourceId) {
    for (const ep of result) {
      const hasInScope = ep.candidatesBySource.some(
        (c) =>
          c.source.sourceId === scopeFilter.sourceId &&
          (!scopeFilter.userId || c.source.userId === scopeFilter.userId),
      );
      ep.missingInScope = !hasInScope;
    }
  }

  result.sort((a, b) => {
    const aUnnumbered = a.season === null || a.episode === null;
    const bUnnumbered = b.season === null || b.episode === null;
    if (aUnnumbered !== bUnnumbered) return aUnnumbered ? 1 : -1;
    if (aUnnumbered && bUnnumbered) return a.key.localeCompare(b.key);

    // Specials (season 0) sort after regular seasons
    if (a.season === 0 && b.season !== 0) return 1;
    if (b.season === 0 && a.season !== 0) return -1;
    if (a.season !== b.season) return (a.season ?? 0) - (b.season ?? 0);
    return (a.episode ?? 0) - (b.episode ?? 0);
  });

  return result;
}

export function isCrossServerEpisodeTransition(
  currentSource: Pick<SourceIdentity, "sourceId" | "userId"> | null | undefined,
  nextSource: Pick<SourceIdentity, "sourceId" | "userId"> | null | undefined,
): boolean {
  if (!currentSource || !nextSource) return false;
  return (
    currentSource.sourceId !== nextSource.sourceId ||
    currentSource.userId !== nextSource.userId
  );
}
