import type { ResolvedPlaybackPlan } from "../../lib/emby/playback";
import type { MpvTrackItem } from "./MpvSurface";

export type SubtitleScript = "zh-hans" | "zh-hant" | "bilingual" | "other";
export type SubtitleRole = "full" | "forced" | "sdh";

export interface RuntimeTrackMapping {
  itemId: string;
  mediaSourceId: string;
  audioByMpvId: ReadonlyMap<number, number>;
  subtitleByMpvId: ReadonlyMap<string, number>;
}

export interface ReportedTrackIndices {
  audioStreamIndex: number | undefined;
  subtitleStreamIndex: number | undefined;
}

export interface ClassifiableAudioTrack {
  label?: string | null;
  title?: string | null;
  language?: string | null;
  lang?: string | null;
  codec?: string | null;
  isDefault?: boolean;
}

export interface ClassifiedAudioTrack {
  language: string;
  isCommentary: boolean;
  isDefault: boolean;
}

export interface ClassifiableSubtitleTrack {
  label?: string | null;
  title?: string | null;
  language?: string | null;
  lang?: string | null;
  codec?: string | null;
  isDefault?: boolean;
  isForced?: boolean;
  isHearingImpaired?: boolean;
}

export interface ClassifiedSubtitleTrack {
  language: string;
  script: SubtitleScript;
  role: SubtitleRole;
  isCommentary: boolean;
  formatRank: number;
}

export interface AudioTrackPreference {
  embyIndex?: number;
  language?: string;
  allowCommentary?: boolean;
}

export type SubtitleTrackPreference =
  | { mode: "off" }
  | {
      mode?: "select";
      embyIndex?: number;
      language?: string;
      script?: SubtitleScript;
      role?: SubtitleRole;
    };

export interface TrackPreferenceLayer {
  audio?: AudioTrackPreference | null;
  subtitle?: SubtitleTrackPreference | null;
}

export interface SeriesTrackPreference extends TrackPreferenceLayer {
  updatedAt: number;
}

export type TrackPreferenceSource =
  | "episodeManual"
  | "seriesMemory"
  | "globalPreference"
  | "serverDefault"
  | "fallback"
  | "none";

export interface TrackSelectionCandidateAudio extends ClassifiableAudioTrack {
  embyIndex: number;
}

export interface TrackSelectionCandidateSubtitle extends ClassifiableSubtitleTrack {
  embyIndex: number;
}

export interface SelectPreferredTracksInput {
  audioTracks: readonly TrackSelectionCandidateAudio[];
  subtitleTracks: readonly TrackSelectionCandidateSubtitle[];
  episodeManual?: TrackPreferenceLayer | null;
  seriesMemory?: TrackPreferenceLayer | null;
  globalPreference?: TrackPreferenceLayer | null;
}

export interface SelectPreferredTracksResult {
  audioEmbyIndex: number | null;
  audioSource: TrackPreferenceSource;
  subtitleEmbyIndex: number | "off" | null;
  subtitleSource: TrackPreferenceSource;
  subtitleFallbackReason?: string;
}

export interface SubtitleDelayBindingKey {
  sourceItemKey: string;
  mediaSourceId: string;
  embyIndex: number;
}

/**
 * Builds an authoritative runtime mapping from live mpv track IDs to Emby/Jellyfin
 * stream indices for a specific playback plan and media source.
 *
 * - Embedded audio & subtitle tracks match strictly by unique `mpvId`.
 * - External subtitles match by load order (`id` ascending) against `plan.externalSubtitles`.
 * - Unmatched or ambiguous tracks are omitted rather than guessed by title or stale index.
 */
export function buildRuntimeTrackMapping(
  plan: Pick<
    ResolvedPlaybackPlan,
    "itemId" | "mediaSourceId" | "audioTracks" | "subtitleTracks" | "externalSubtitles"
  >,
  liveTracks: readonly MpvTrackItem[],
): RuntimeTrackMapping {
  const audioByMpvId = new Map<number, number>();
  const subtitleByMpvId = new Map<string, number>();

  const uniqueAudioByMpvId = new Map<number, number | null>();
  for (const track of plan.audioTracks) {
    if (uniqueAudioByMpvId.has(track.mpvId)) {
      uniqueAudioByMpvId.set(track.mpvId, null);
    } else {
      uniqueAudioByMpvId.set(track.mpvId, track.embyIndex);
    }
  }

  const uniqueEmbeddedSubByMpvId = new Map<number, number | null>();
  for (const track of plan.subtitleTracks) {
    if (track.isExternal || track.mpvId === null) continue;
    if (uniqueEmbeddedSubByMpvId.has(track.mpvId)) {
      uniqueEmbeddedSubByMpvId.set(track.mpvId, null);
    } else {
      uniqueEmbeddedSubByMpvId.set(track.mpvId, track.embyIndex);
    }
  }

  const liveExternalSubs: MpvTrackItem[] = [];

  for (const live of liveTracks) {
    if (live.type === "audio") {
      const embyIndex = uniqueAudioByMpvId.get(live.id);
      if (typeof embyIndex === "number") {
        audioByMpvId.set(live.id, embyIndex);
      }
      continue;
    }

    if (live.type === "sub") {
      if (live.external) {
        liveExternalSubs.push(live);
      } else {
        const embyIndex = uniqueEmbeddedSubByMpvId.get(live.id);
        if (typeof embyIndex === "number") {
          subtitleByMpvId.set(String(live.id), embyIndex);
        }
      }
    }
  }

  liveExternalSubs.sort((a, b) => a.id - b.id);
  const pairCount = Math.min(liveExternalSubs.length, plan.externalSubtitles.length);
  for (let i = 0; i < pairCount; i++) {
    const live = liveExternalSubs[i]!;
    const planned = plan.externalSubtitles[i]!;
    subtitleByMpvId.set(String(live.id), planned.embyIndex);
  }

  return {
    itemId: plan.itemId,
    mediaSourceId: plan.mediaSourceId,
    audioByMpvId,
    subtitleByMpvId,
  };
}

/**
 * Resolves the authoritative Emby/Jellyfin stream indices to report.
 *
 * - `selectedSubId === "no"` always reports `-1`.
 * - Mapped live tracks report their exact `embyIndex`.
 * - Unmatched tracks report `undefined` (never stale initial indices).
 */
export function resolveReportedTrackIndices(
  mapping: RuntimeTrackMapping | null,
  selectedAudioId: number | null,
  selectedSubId: string,
): ReportedTrackIndices {
  const audioStreamIndex =
    mapping && selectedAudioId !== null ? mapping.audioByMpvId.get(selectedAudioId) : undefined;

  let subtitleStreamIndex: number | undefined;
  if (selectedSubId === "no") {
    subtitleStreamIndex = -1;
  } else if (mapping) {
    subtitleStreamIndex = mapping.subtitleByMpvId.get(selectedSubId);
  }

  return { audioStreamIndex, subtitleStreamIndex };
}

const LANGUAGE_ALIASES: Record<string, string> = {
  zh: "zh",
  chi: "zh",
  zho: "zh",
  cmn: "zh",
  yue: "zh",
  chs: "zh",
  cht: "zh",
  "zh-cn": "zh",
  "zh-sg": "zh",
  "zh-tw": "zh",
  "zh-hk": "zh",
  "zh-mo": "zh",
  "zh-hans": "zh",
  "zh-hant": "zh",
  chinese: "zh",
  en: "en",
  eng: "en",
  english: "en",
  ja: "ja",
  jpn: "ja",
  jp: "ja",
  japanese: "ja",
  ko: "ko",
  kor: "ko",
  korean: "ko",
  fr: "fr",
  fre: "fr",
  fra: "fr",
  french: "fr",
  de: "de",
  ger: "de",
  deu: "de",
  german: "de",
  es: "es",
  spa: "es",
  spanish: "es",
  ru: "ru",
  rus: "ru",
  russian: "ru",
  it: "it",
  ita: "it",
  italian: "it",
  pt: "pt",
  por: "pt",
  portuguese: "pt",
};

export function normalizeTrackLanguage(raw?: string | null): string {
  if (!raw) return "";
  const cleaned = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!cleaned || cleaned === "und" || cleaned === "unknown") return "";
  if (LANGUAGE_ALIASES[cleaned]) return LANGUAGE_ALIASES[cleaned]!;
  const primary = cleaned.split("-")[0] ?? "";
  return LANGUAGE_ALIASES[primary] ?? primary;
}

function inferLanguageFromLabel(label: string): string {
  if (!label) return "";
  if (
    /中文|国语|國語|普通话|粤语|粵語|简体|簡體|繁体|繁體|简中|繁中|简英|繁英|中英|中日|\b(chs|cht|chinese|mandarin|cantonese)\b/i.test(
      label,
    )
  ) {
    return "zh";
  }
  if (/日语|日語|日本語|\b(jpn|japanese)\b/i.test(label)) return "ja";
  if (/英语|英語|英文|\b(eng|english)\b/i.test(label)) return "en";
  if (/韩语|韓語|한국어|\b(kor|korean)\b/i.test(label)) return "ko";
  return "";
}

const COMMENTARY_RE =
  /\b(commentary|director'?s?\s*commentary|cast\s*commentary|audio\s*description|descriptive\s*audio|visual\s*description)\b|评论音轨|評論音軌|导演评论|導演評論|演职员评论|演職員評論|解说音轨|解說音軌|口述影像|副音轨|副音軌|オーディオコメンタリー|コメンタリー/i;

const FORCED_SUB_RE =
  /\b(forced|signs?\s*(?:&|and|\/)\s*songs?|signs?\s*only)\b|强制|強制|仅标牌|僅標牌|标牌字幕|標牌字幕|特效标牌/i;

const SDH_SUB_RE =
  /\b(sdh|cc|closed\s*captions?|hearing\s*impaired)\b|[\[(]\s*hi\s*[\])]|听障|聽障|隐藏字幕|隱藏字幕/i;

const BILINGUAL_SUB_RE =
  /双语|雙語|双字|雙字|简英|簡英|繁英|简日|簡日|繁日|中日|中英|简中英|繁中英|简双|繁双|bilingual|dual|\b(?:chs|cht|sc|tc|zh)\s*[+&/\-]\s*(?:eng|en|jpn|ja|jp)\b|\b(?:eng|en|jpn|ja|jp)\s*[+&/\-]\s*(?:chs|cht|sc|tc|zh)\b/i;

const ZH_HANS_RE =
  /zh[-_]hans|zh[-_]cn|zh[-_]sg|\b(?:chs|gb|sc|hans|simplified)\b|简体|簡體|简中|簡中|简字/i;

const ZH_HANT_RE =
  /zh[-_]hant|zh[-_]tw|zh[-_]hk|zh[-_]mo|\b(?:cht|big5|tc|hant|traditional)\b|繁体|繁體|繁中|繁字|正体|正體/i;

function combinedTrackText(track: { label?: string | null; title?: string | null }): string {
  return [track.title, track.label].filter(Boolean).join(" ").trim();
}

export function classifyAudioTrack(track: ClassifiableAudioTrack): ClassifiedAudioTrack {
  const text = combinedTrackText(track);
  const rawLang = track.language ?? track.lang ?? "";
  const language = normalizeTrackLanguage(rawLang) || inferLanguageFromLabel(text);
  const isCommentary = COMMENTARY_RE.test(text);
  return {
    language,
    isCommentary,
    isDefault: Boolean(track.isDefault),
  };
}

function resolveSubtitleFormatRank(codec?: string | null, labelText?: string): number {
  const normalizedCodec = (codec ?? "").trim().toLowerCase();
  if (normalizedCodec === "ass" || normalizedCodec === "ssa") return 3;
  if (normalizedCodec === "srt" || normalizedCodec === "subrip") return 2;
  if (
    normalizedCodec === "pgs" ||
    normalizedCodec === "pgssub" ||
    normalizedCodec === "hdmv_pgs_subtitle"
  ) {
    return 1;
  }

  if (labelText) {
    if (/\b(ass|ssa)\b/i.test(labelText)) return 3;
    if (/\b(srt|subrip)\b/i.test(labelText)) return 2;
    if (/\b(pgs|pgssub)\b/i.test(labelText)) return 1;
  }
  return 0;
}

export function classifySubtitleTrack(track: ClassifiableSubtitleTrack): ClassifiedSubtitleTrack {
  const text = combinedTrackText(track);
  const rawLang = track.language ?? track.lang ?? "";
  const combined = `${rawLang} ${text}`.trim();

  const language = normalizeTrackLanguage(rawLang) || inferLanguageFromLabel(text);

  let script: SubtitleScript = "other";
  if (BILINGUAL_SUB_RE.test(combined)) {
    script = "bilingual";
  } else if (ZH_HANS_RE.test(combined)) {
    script = "zh-hans";
  } else if (ZH_HANT_RE.test(combined)) {
    script = "zh-hant";
  }

  let role: SubtitleRole = "full";
  if (track.isForced || FORCED_SUB_RE.test(text)) {
    role = "forced";
  } else if (track.isHearingImpaired || SDH_SUB_RE.test(text)) {
    role = "sdh";
  }

  const isCommentary = COMMENTARY_RE.test(text);
  const formatRank = resolveSubtitleFormatRank(track.codec, text);

  return {
    language,
    script,
    role,
    isCommentary,
    formatRank,
  };
}

interface IndexedAudio {
  index: number;
  track: TrackSelectionCandidateAudio;
  classified: ClassifiedAudioTrack;
}

interface IndexedSubtitle {
  index: number;
  track: TrackSelectionCandidateSubtitle;
  classified: ClassifiedSubtitleTrack;
}

function pickBestAudioFromPreference(
  candidates: readonly IndexedAudio[],
  pref: AudioTrackPreference,
): IndexedAudio | null {
  if (typeof pref.embyIndex === "number") {
    return candidates.find((c) => c.track.embyIndex === pref.embyIndex) ?? null;
  }
  const desiredLang = normalizeTrackLanguage(pref.language);
  if (!desiredLang) return null;

  const allowCommentary = Boolean(pref.allowCommentary);
  const matched = candidates.filter(
    (c) =>
      c.classified.language === desiredLang &&
      (allowCommentary || !c.classified.isCommentary),
  );
  if (matched.length === 0) return null;

  return (
    [...matched].sort((a, b) => {
      if (a.classified.isCommentary !== b.classified.isCommentary) {
        return a.classified.isCommentary ? 1 : -1;
      }
      if (a.classified.isDefault !== b.classified.isDefault) {
        return a.classified.isDefault ? -1 : 1;
      }
      return a.index - b.index;
    })[0] ?? null
  );
}

function compareSubtitleCandidates(a: IndexedSubtitle, b: IndexedSubtitle): number {
  if (a.classified.formatRank !== b.classified.formatRank) {
    return b.classified.formatRank - a.classified.formatRank;
  }
  const aDefault = Boolean(a.track.isDefault);
  const bDefault = Boolean(b.track.isDefault);
  if (aDefault !== bDefault) {
    return aDefault ? -1 : 1;
  }
  return a.index - b.index;
}

function pickBestSubtitleFromPreference(
  candidates: readonly IndexedSubtitle[],
  pref: Exclude<SubtitleTrackPreference, { mode: "off" }>,
): IndexedSubtitle | null {
  if (typeof pref.embyIndex === "number") {
    return candidates.find((c) => c.track.embyIndex === pref.embyIndex) ?? null;
  }
  const desiredLang = normalizeTrackLanguage(pref.language);
  const desiredScript = pref.script;
  if (!desiredLang && !desiredScript) return null;

  const desiredRole: SubtitleRole = pref.role ?? "full";
  const matched = candidates.filter((c) => {
    if (c.classified.isCommentary) return false;
    if (c.classified.role !== desiredRole) return false;
    if (desiredLang && c.classified.language !== desiredLang) return false;
    if (desiredScript && c.classified.script !== desiredScript) return false;
    return true;
  });
  if (matched.length === 0) return null;

  return [...matched].sort(compareSubtitleCandidates)[0] ?? null;
}

function pickDefaultSubtitle(candidates: readonly IndexedSubtitle[]): IndexedSubtitle | null {
  if (candidates.length === 0) return null;
  const fullNormal = candidates.filter(
    (c) => c.classified.role === "full" && !c.classified.isCommentary,
  );
  const pool = fullNormal.length > 0 ? fullNormal : candidates;
  const defaults = pool.filter((c) => Boolean(c.track.isDefault));
  if (defaults.length > 0) {
    return [...defaults].sort(compareSubtitleCandidates)[0] ?? null;
  }
  return [...pool].sort(compareSubtitleCandidates)[0] ?? null;
}

/**
 * Selects preferred audio and subtitle tracks using strict priority:
 * `episodeManual > seriesMemory > globalPreference > serverDefault`.
 *
 * Pure function: never mutates `seriesMemory` when an episode lacks a preferred track.
 * Explicit `"off"` subtitle preference always overrides lower layers and server defaults.
 */
export function selectPreferredTracks(
  input: SelectPreferredTracksInput,
): SelectPreferredTracksResult {
  const audioCandidates: IndexedAudio[] = input.audioTracks.map((track, index) => ({
    index,
    track,
    classified: classifyAudioTrack(track),
  }));
  const subtitleCandidates: IndexedSubtitle[] = input.subtitleTracks.map((track, index) => ({
    index,
    track,
    classified: classifySubtitleTrack(track),
  }));

  const layers: ReadonlyArray<{
    source: "episodeManual" | "seriesMemory" | "globalPreference";
    layer: TrackPreferenceLayer | null | undefined;
  }> = [
    { source: "episodeManual", layer: input.episodeManual },
    { source: "seriesMemory", layer: input.seriesMemory },
    { source: "globalPreference", layer: input.globalPreference },
  ];

  // Audio selection
  let audioEmbyIndex: number | null = null;
  let audioSource: TrackPreferenceSource = "none";

  for (const { source, layer } of layers) {
    if (!layer?.audio) continue;
    const picked = pickBestAudioFromPreference(audioCandidates, layer.audio);
    if (picked) {
      audioEmbyIndex = picked.track.embyIndex;
      audioSource = source;
      break;
    }
  }

  if (audioEmbyIndex === null && audioCandidates.length > 0) {
    const normalAudio = audioCandidates.filter((c) => !c.classified.isCommentary);
    const pool = normalAudio.length > 0 ? normalAudio : audioCandidates;
    const defaultTrack = pool.find((c) => c.classified.isDefault) ?? pool[0]!;
    audioEmbyIndex = defaultTrack.track.embyIndex;
    audioSource = "serverDefault";
  }

  // Subtitle selection
  let subtitleEmbyIndex: number | "off" | null = null;
  let subtitleSource: TrackPreferenceSource = "none";
  let subtitleFallbackReason: string | undefined;
  let missedPreferredSub: {
    source: "episodeManual" | "seriesMemory" | "globalPreference";
    pref: Exclude<SubtitleTrackPreference, { mode: "off" }>;
  } | null = null;

  for (const { source, layer } of layers) {
    const subPref = layer?.subtitle;
    if (!subPref) continue;
    if (subPref.mode === "off") {
      subtitleEmbyIndex = "off";
      subtitleSource = source;
      break;
    }
    const picked = pickBestSubtitleFromPreference(subtitleCandidates, subPref);
    if (picked) {
      subtitleEmbyIndex = picked.track.embyIndex;
      subtitleSource = source;
      break;
    }
    if (!missedPreferredSub) {
      missedPreferredSub = { source, pref: subPref };
    }
  }

  if (subtitleEmbyIndex === null && missedPreferredSub && subtitleCandidates.length > 0) {
    const { source, pref } = missedPreferredSub;
    const targetDesc =
      pref.script ?? normalizeTrackLanguage(pref.language) ?? String(pref.embyIndex ?? "unknown");
    subtitleFallbackReason = `${source}:missing:${targetDesc}`;

    const desiredLang = normalizeTrackLanguage(pref.language);
    const desiredRole: SubtitleRole = pref.role ?? "full";
    if (desiredLang) {
      const sameLangPool = subtitleCandidates.filter(
        (c) =>
          !c.classified.isCommentary &&
          c.classified.role === desiredRole &&
          c.classified.language === desiredLang,
      );
      if (sameLangPool.length > 0) {
        const bestSameLang = [...sameLangPool].sort(compareSubtitleCandidates)[0]!;
        subtitleEmbyIndex = bestSameLang.track.embyIndex;
        subtitleSource = "fallback";
      }
    }
  }

  if (subtitleEmbyIndex === null && subtitleCandidates.length > 0) {
    const fallbackDefault = pickDefaultSubtitle(subtitleCandidates);
    if (fallbackDefault) {
      subtitleEmbyIndex = fallbackDefault.track.embyIndex;
      subtitleSource = missedPreferredSub ? "fallback" : "serverDefault";
    }
  }

  if (missedPreferredSub && !subtitleFallbackReason) {
    const { source, pref } = missedPreferredSub;
    const targetDesc =
      pref.script ?? normalizeTrackLanguage(pref.language) ?? String(pref.embyIndex ?? "unknown");
    subtitleFallbackReason = `${source}:missing:${targetDesc}`;
  }

  return {
    audioEmbyIndex,
    audioSource,
    subtitleEmbyIndex,
    subtitleSource,
    ...(subtitleFallbackReason ? { subtitleFallbackReason } : {}),
  };
}

export interface ConfirmedTrackSelection {
  audioEmbyIndex: number | null;
  subtitle: { off: true } | { off: false; embyIndex: number | null };
}

/**
 * Extracts the last confirmed server-side stream indices from a runtime mapping.
 * The mapping must belong to the same plan; otherwise falls back to plan initial values.
 */
export function extractConfirmedTrackSelection(
  plan: ResolvedPlaybackPlan,
  mapping: RuntimeTrackMapping | null,
  selectedAudioId: number | null,
  selectedSubId: string,
): ConfirmedTrackSelection {
  const mappingMatches =
    mapping !== null &&
    mapping.itemId === plan.itemId &&
    mapping.mediaSourceId === plan.mediaSourceId;

  let audioEmbyIndex: number | null = null;
  if (mappingMatches && selectedAudioId !== null) {
    audioEmbyIndex = mapping.audioByMpvId.get(selectedAudioId) ?? null;
  }
  if (audioEmbyIndex === null) {
    audioEmbyIndex = plan.initialAudioEmbyIndex ?? null;
  }

  if (selectedSubId === "no") {
    return { audioEmbyIndex, subtitle: { off: true } };
  }
  let subtitleEmbyIndex: number | null = null;
  if (mappingMatches) {
    subtitleEmbyIndex = mapping.subtitleByMpvId.get(selectedSubId) ?? null;
  }
  if (subtitleEmbyIndex === null) {
    subtitleEmbyIndex = plan.initialSubtitleEmbyIndex ?? null;
  }
  if (subtitleEmbyIndex === null && plan.initialSubtitleMpvId === "no") {
    return { audioEmbyIndex, subtitle: { off: true } };
  }
  return { audioEmbyIndex, subtitle: { off: false, embyIndex: subtitleEmbyIndex } };
}

/**
 * Re-maps a confirmed selection onto a new/reloaded plan using its own track tables.
 * Never carries mpv track numbers across files; external subtitle selection is derived
 * from the matched Emby stream index.
 */
export function applyTrackSelectionToPlan(
  plan: ResolvedPlaybackPlan,
  selection: ConfirmedTrackSelection,
): ResolvedPlaybackPlan {
  let next: ResolvedPlaybackPlan = { ...plan };
  if (selection.audioEmbyIndex !== null) {
    const audio = plan.audioTracks.find((track) => track.embyIndex === selection.audioEmbyIndex);
    if (audio) {
      next = {
        ...next,
        initialAudioMpvId: audio.mpvId,
        initialAudioEmbyIndex: audio.embyIndex,
      };
    }
  }
  if (selection.subtitle.off) {
    next = {
      ...next,
      initialSubtitleMpvId: "no",
      initialSubtitleEmbyIndex: null,
      externalSubtitles: next.externalSubtitles.map((sub) => ({ ...sub, select: false })),
    };
  } else if (selection.subtitle.embyIndex !== null) {
    const targetIndex = selection.subtitle.embyIndex;
    const sub = plan.subtitleTracks.find((track) => track.embyIndex === targetIndex);
    if (sub) {
      const embedded = !sub.isExternal && sub.mpvId !== null;
      next = {
        ...next,
        initialSubtitleMpvId: embedded ? String(sub.mpvId) : "no",
        initialSubtitleEmbyIndex: sub.embyIndex,
        externalSubtitles: next.externalSubtitles.map((entry) => ({
          ...entry,
          select: entry.embyIndex === sub.embyIndex,
        })),
      };
    }
  }
  return next;
}

/**
 * Builds a portable series track preference from a plan selection.
 * Prefers language/script/role over raw stream indices so adjacent episodes with
 * different track ordering still resolve to the same logical track.
 */
export function buildSeriesTrackPreference(
  plan: ResolvedPlaybackPlan,
  selection: { audioEmbyIndex?: number | null; subtitleEmbyIndex?: number | "off" | null },
): TrackPreferenceLayer {
  const layer: TrackPreferenceLayer = {};
  if (selection.audioEmbyIndex !== undefined && selection.audioEmbyIndex !== null) {
    const audio = plan.audioTracks.find((track) => track.embyIndex === selection.audioEmbyIndex);
    if (audio) {
      const classified = classifyAudioTrack(audio);
      layer.audio = classified.language
        ? { language: classified.language, allowCommentary: classified.isCommentary }
        : { embyIndex: audio.embyIndex };
    } else {
      layer.audio = { embyIndex: selection.audioEmbyIndex };
    }
  }
  if (selection.subtitleEmbyIndex === "off") {
    layer.subtitle = { mode: "off" };
  } else if (typeof selection.subtitleEmbyIndex === "number") {
    const sub = plan.subtitleTracks.find((track) => track.embyIndex === selection.subtitleEmbyIndex);
    if (sub) {
      const classified = classifySubtitleTrack(sub);
      if (classified.language || classified.script !== "other" || classified.role !== "full") {
        layer.subtitle = {
          mode: "select",
          ...(classified.language ? { language: classified.language } : {}),
          ...(classified.script !== "other" ? { script: classified.script } : {}),
          role: classified.role,
        };
      } else {
        layer.subtitle = { mode: "select", embyIndex: sub.embyIndex };
      }
    } else {
      layer.subtitle = { mode: "select", embyIndex: selection.subtitleEmbyIndex };
    }
  }
  return layer;
}

export const subtitleDelayBindings = new Map<string, number>();

export function formatSubtitleDelayKey(key: SubtitleDelayBindingKey): string {
  return `${key.sourceItemKey}::${key.mediaSourceId}::${key.embyIndex}`;
}

function isSameSubtitleDelayKey(
  a: SubtitleDelayBindingKey | null,
  b: SubtitleDelayBindingKey | null,
): boolean {
  if (!a || !b) return false;
  return (
    a.sourceItemKey === b.sourceItemKey &&
    a.mediaSourceId === b.mediaSourceId &&
    a.embyIndex === b.embyIndex
  );
}

export function getSubtitleDelay(key: SubtitleDelayBindingKey | null): number {
  if (!key) return 0;
  return subtitleDelayBindings.get(formatSubtitleDelayKey(key)) ?? 0;
}

export function setSubtitleDelay(key: SubtitleDelayBindingKey, delaySeconds: number): number {
  const sanitized = Number.isFinite(delaySeconds) ? (delaySeconds === 0 ? 0 : delaySeconds) : 0;
  const serialized = formatSubtitleDelayKey(key);
  if (sanitized === 0) {
    subtitleDelayBindings.delete(serialized);
  } else {
    subtitleDelayBindings.set(serialized, sanitized);
  }
  return sanitized;
}

/**
 * Resolves subtitle delay when switching episodes, media sources (cuts), or tracks.
 * Resets delay to `0` on episode/cut/track change unless `carryOver === true`.
 */
export function resetSubtitleDelayOnSwitch(
  prevKey: SubtitleDelayBindingKey | null,
  nextKey: SubtitleDelayBindingKey | null,
  carryOver = false,
): number {
  if (isSameSubtitleDelayKey(prevKey, nextKey)) {
    return getSubtitleDelay(nextKey);
  }
  if (carryOver && prevKey && nextKey) {
    const carried = getSubtitleDelay(prevKey);
    return setSubtitleDelay(nextKey, carried);
  }
  if (nextKey) {
    return setSubtitleDelay(nextKey, 0);
  }
  return 0;
}

export function clearSubtitleDelayBindings(): void {
  subtitleDelayBindings.clear();
}
