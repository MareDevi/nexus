import type { MediaSource, MediaStream } from "../../lib/mediabrowser/media";

export type SmartCategory =
  | "movies"
  | "series"
  | "animation"
  | "anime"
  | "variety"
  | "movie-cn"
  | "movie-jp-kr"
  | "movie-western";

export const SMART_CATEGORIES: readonly SmartCategory[] = [
  "movies",
  "series",
  "animation",
  "anime",
  "variety",
  "movie-cn",
  "movie-jp-kr",
  "movie-western",
] as const;

const SMART_CATEGORY_SET = new Set<string>(SMART_CATEGORIES);

export function isSmartCategory(value: unknown): value is SmartCategory {
  return typeof value === "string" && SMART_CATEGORY_SET.has(value);
}

export interface ClassificationInput {
  kind: "movie" | "series" | "episode" | "other";
  genres?: readonly string[];
  tags?: readonly string[];
  productionLocations?: readonly string[];
  libraryName?: string;
  manualCategories?: readonly SmartCategory[];
  libraryMappedCategories?: readonly SmartCategory[];
}

export interface ClassificationResult {
  categories: SmartCategory[];
  suggestedCategories: SmartCategory[];
  source: "manual" | "metadata" | "library-map" | "default";
  needsMetadataEnrichment: boolean;
}

export interface SameFileFilter {
  minHeight?: number;
  audioLanguage?: string;
  subtitleLanguage?: string;
  hdrOnly?: boolean;
}

export type SameFileFilterResult = "match" | "no-match" | "pending-check";

const ANIMATION_TOKENS = new Set([
  "animation",
  "anime",
  "cartoon",
  "donghua",
  "动画",
  "动漫",
  "番剧",
  "日漫",
  "国漫",
  "日本动画",
]);

const EXPLICIT_ANIME_TOKENS = new Set([
  "anime",
  "日漫",
  "番剧",
  "新番",
  "日本动画",
]);

const VARIETY_TOKENS = new Set([
  "reality",
  "reality tv",
  "reality-tv",
  "variety",
  "talk",
  "talk show",
  "talk-show",
  "game show",
  "game-show",
  "综艺",
  "真人秀",
  "脱口秀",
  "晚会",
  "选秀",
]);

const JAPAN_LOCATIONS = new Set(["japan", "jp", "jpn", "日本"]);

const KOREA_LOCATIONS = new Set([
  "south korea",
  "korea",
  "republic of korea",
  "kr",
  "kor",
  "韩国",
  "南韩",
]);

const CHINA_LOCATIONS = new Set([
  "china",
  "cn",
  "chn",
  "hong kong",
  "hk",
  "hkg",
  "taiwan",
  "tw",
  "twn",
  "macao",
  "macau",
  "mo",
  "中国",
  "中国大陆",
  "内地",
  "大陆",
  "香港",
  "中国香港",
  "台湾",
  "中国台湾",
  "澳门",
  "中国澳门",
  "华语",
]);

const WESTERN_LOCATIONS = new Set([
  "united states",
  "united states of america",
  "usa",
  "us",
  "united kingdom",
  "uk",
  "gb",
  "gbr",
  "england",
  "canada",
  "ca",
  "can",
  "france",
  "fr",
  "fra",
  "germany",
  "de",
  "deu",
  "italy",
  "it",
  "ita",
  "spain",
  "es",
  "esp",
  "australia",
  "au",
  "aus",
  "new zealand",
  "nz",
  "ireland",
  "ie",
  "sweden",
  "se",
  "denmark",
  "dk",
  "norway",
  "no",
  "netherlands",
  "nl",
  "belgium",
  "be",
  "switzerland",
  "ch",
  "austria",
  "at",
  "poland",
  "pl",
  "czech republic",
  "czechia",
  "cz",
  "mexico",
  "mx",
  "brazil",
  "br",
  "argentina",
  "ar",
  "europe",
  "western",
  "美国",
  "英国",
  "加拿大",
  "法国",
  "德国",
  "意大利",
  "西班牙",
  "澳大利亚",
  "新西兰",
  "爱尔兰",
  "瑞典",
  "丹麦",
  "挪威",
  "荷兰",
  "比利时",
  "瑞士",
  "奥地利",
  "波兰",
  "墨西哥",
  "巴西",
  "欧美",
]);

function normalizeTokens(list?: readonly string[]): string[] {
  if (!list || list.length === 0) return [];
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function dedupeCategories(categories: readonly SmartCategory[]): SmartCategory[] {
  const seen = new Set<SmartCategory>();
  const out: SmartCategory[] = [];
  for (const cat of categories) {
    if (!isSmartCategory(cat) || seen.has(cat)) continue;
    seen.add(cat);
    out.push(cat);
  }
  return out;
}

function suggestCategoriesFromLibraryName(
  libraryName: string | undefined,
  kind: ClassificationInput["kind"],
): SmartCategory[] {
  const raw = libraryName?.trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const suggested: SmartCategory[] = [];

  if (/(?:日漫|新番|番剧|追番|\banime\b)/i.test(lower)) {
    if (kind === "movie") {
      suggested.push("movies", "animation", "movie-jp-kr");
    } else {
      suggested.push("series", "animation", "anime");
    }
  } else if (/(?:动画|动漫|cartoon|animation)/i.test(lower)) {
    suggested.push("animation");
  }

  if (/(?:综艺|真人秀|脱口秀|variety|reality)/i.test(lower)) {
    suggested.push("variety");
  }

  if (/(?:华语|国语|国产|港台|港片)/i.test(lower)) {
    if (kind === "movie") suggested.push("movies");
    suggested.push("movie-cn");
  }

  if (/(?:日韩|日本电影|韩国电影)/i.test(lower)) {
    if (kind === "movie") suggested.push("movies");
    suggested.push("movie-jp-kr");
  }

  if (/(?:欧美|好莱坞|西方|western)/i.test(lower)) {
    if (kind === "movie") suggested.push("movies");
    suggested.push("movie-western");
  }

  if (/(?:电影|\bmovies?\b|\bfilms?\b)/i.test(lower)) {
    suggested.push("movies");
  }

  if (/(?:剧集|电视剧|美剧|日剧|韩剧|国剧|\bseries\b|\btv\s*shows?\b)/i.test(lower)) {
    suggested.push("series");
  }

  return dedupeCategories(suggested);
}

function matchesAnyToken(tokens: readonly string[], dict: ReadonlySet<string>): boolean {
  for (const token of tokens) {
    if (dict.has(token)) return true;
  }
  return false;
}

function detectRegions(locations: readonly string[]): {
  isJapan: boolean;
  isKorea: boolean;
  isChina: boolean;
  isWestern: boolean;
} {
  let isJapan = false;
  let isKorea = false;
  let isChina = false;
  let isWestern = false;

  for (const loc of locations) {
    if (JAPAN_LOCATIONS.has(loc)) isJapan = true;
    if (KOREA_LOCATIONS.has(loc)) isKorea = true;
    if (CHINA_LOCATIONS.has(loc)) isChina = true;
    if (WESTERN_LOCATIONS.has(loc)) isWestern = true;
  }

  return { isJapan, isKorea, isChina, isWestern };
}

export function classifyWork(input: ClassificationInput): ClassificationResult {
  const genres = normalizeTokens(input.genres);
  const tags = normalizeTokens(input.tags);
  const locations = normalizeTokens(input.productionLocations);
  const combinedDescriptors = [...genres, ...tags];
  const suggestedCategories = suggestCategoriesFromLibraryName(input.libraryName, input.kind);

  const hasGenres = genres.length > 0;
  const hasLocations = locations.length > 0;
  const hasVerifiedMetadata = combinedDescriptors.length > 0 || hasLocations;
  const missingForEnrichment =
    (input.kind === "movie" || input.kind === "series") && (!hasGenres || !hasLocations);

  const manual = dedupeCategories(input.manualCategories ?? []);
  if (manual.length > 0) {
    return {
      categories: manual,
      suggestedCategories,
      source: "manual",
      needsMetadataEnrichment: false,
    };
  }

  if (hasVerifiedMetadata) {
    const categories: SmartCategory[] = [];
    const isAnimation = matchesAnyToken(combinedDescriptors, ANIMATION_TOKENS);
    const hasExplicitAnime = matchesAnyToken(combinedDescriptors, EXPLICIT_ANIME_TOKENS);
    const isVariety = matchesAnyToken(combinedDescriptors, VARIETY_TOKENS);
    const regions = detectRegions(locations);

    if (input.kind === "movie") {
      categories.push("movies");
      if (isAnimation) {
        categories.push("animation");
      }
      if (isVariety) {
        categories.push("variety");
      }
      if (regions.isChina) categories.push("movie-cn");
      if (regions.isJapan || regions.isKorea) categories.push("movie-jp-kr");
      if (regions.isWestern) categories.push("movie-western");
    } else if (input.kind === "series") {
      categories.push("series");
      if (isAnimation) {
        categories.push("animation");
        if (regions.isJapan || hasExplicitAnime) {
          categories.push("anime");
        }
      }
      if (isVariety) {
        categories.push("variety");
      }
    } else {
      if (isAnimation) categories.push("animation");
      if (isVariety) categories.push("variety");
    }

    return {
      categories: dedupeCategories(categories),
      suggestedCategories,
      source: "metadata",
      needsMetadataEnrichment: missingForEnrichment,
    };
  }

  const libraryMapped = dedupeCategories(input.libraryMappedCategories ?? []);
  if (libraryMapped.length > 0) {
    return {
      categories: libraryMapped,
      suggestedCategories,
      source: "library-map",
      needsMetadataEnrichment: missingForEnrichment,
    };
  }

  const fallback: SmartCategory[] =
    input.kind === "movie" ? ["movies"] : input.kind === "series" ? ["series"] : [];

  return {
    categories: fallback,
    suggestedCategories,
    source: "default",
    needsMetadataEnrichment: missingForEnrichment,
  };
}

const LANGUAGE_ALIASES: Record<string, readonly string[]> = {
  zh: ["zh", "zho", "chi", "cmn", "mandarin", "chinese", "chs", "cht", "zh-cn", "zh-tw", "zh-hans", "zh-hant", "中文", "国语", "普通话", "简体", "繁体"],
  yue: ["yue", "cantonese", "粤语", "广东话"],
  en: ["en", "eng", "english", "英语", "英文"],
  ja: ["ja", "jpn", "japanese", "日语", "日文"],
  ko: ["ko", "kor", "korean", "韩语", "韩文"],
};

function expandLanguageGroup(raw: string): readonly string[] {
  const norm = raw.trim().toLowerCase();
  if (!norm) return [];
  for (const aliases of Object.values(LANGUAGE_ALIASES)) {
    if (aliases.includes(norm)) return aliases;
  }
  return [norm];
}

function streamMatchesLanguage(stream: MediaStream, targetLanguage: string): boolean {
  const candidates = expandLanguageGroup(targetLanguage);
  if (candidates.length === 0) return true;

  const fields = [stream.Language, stream.Title, stream.DisplayTitle]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  if (fields.length === 0) return false;

  for (const field of fields) {
    for (const alias of candidates) {
      if (field === alias) return true;
      if (alias.length >= 2 && field.includes(alias)) return true;
    }
  }
  return false;
}

function isHdrVideoStream(stream: MediaStream): boolean {
  const videoRange = (stream.VideoRange ?? "").trim().toLowerCase();
  if (videoRange) {
    if (videoRange === "sdr") return false;
    if (/(?:hdr|dolby|dovi|pq|hlg)/.test(videoRange)) return true;
  }
  const colorSpace = (stream.ColorSpace ?? "").trim().toLowerCase();
  if (colorSpace.includes("bt2020")) return true;
  const displayTitle = (stream.DisplayTitle ?? "").trim().toLowerCase();
  if (/(?:hdr|dolby\s*vision|dovi)/.test(displayTitle)) return true;
  return false;
}

export function matchesSameFileFilter(
  sources: readonly MediaSource[] | undefined,
  filter: SameFileFilter,
): SameFileFilterResult {
  const needsHeight = typeof filter.minHeight === "number" && filter.minHeight > 0;
  const needsAudio = Boolean(filter.audioLanguage?.trim());
  const needsSubtitle = Boolean(filter.subtitleLanguage?.trim());
  const needsHdr = filter.hdrOnly === true;

  if (!needsHeight && !needsAudio && !needsSubtitle && !needsHdr) {
    return "match";
  }

  if (!sources || sources.length === 0) {
    return "pending-check";
  }

  let hasIncompleteSource = false;

  for (const source of sources) {
    const streams = source.MediaStreams;
    if (!streams || streams.length === 0) {
      hasIncompleteSource = true;
      continue;
    }

    const videoStreams = streams.filter((s) => s.Type === "Video");
    const audioStreams = streams.filter((s) => s.Type === "Audio");
    const subtitleStreams = streams.filter((s) => s.Type === "Subtitle");

    let sourceIncomplete = false;
    let sourceMatches = true;

    if (needsHeight) {
      const heights = videoStreams
        .map((s) => s.Height)
        .filter((h): h is number => typeof h === "number" && Number.isFinite(h) && h > 0);
      if (heights.length === 0) {
        sourceIncomplete = true;
        sourceMatches = false;
      } else if (!heights.some((h) => h >= filter.minHeight!)) {
        sourceMatches = false;
      }
    }

    if (sourceMatches && needsHdr) {
      if (videoStreams.length === 0) {
        sourceIncomplete = true;
        sourceMatches = false;
      } else if (!videoStreams.some((s) => isHdrVideoStream(s))) {
        sourceMatches = false;
      }
    }

    if (sourceMatches && needsAudio) {
      if (audioStreams.length === 0) {
        sourceMatches = false;
      } else if (!audioStreams.some((s) => streamMatchesLanguage(s, filter.audioLanguage!))) {
        sourceMatches = false;
      }
    }

    if (sourceMatches && needsSubtitle) {
      if (subtitleStreams.length === 0) {
        sourceMatches = false;
      } else if (!subtitleStreams.some((s) => streamMatchesLanguage(s, filter.subtitleLanguage!))) {
        sourceMatches = false;
      }
    }

    if (sourceMatches) {
      return "match";
    }
    if (sourceIncomplete) {
      hasIncompleteSource = true;
    }
  }

  return hasIncompleteSource ? "pending-check" : "no-match";
}
