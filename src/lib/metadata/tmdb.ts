import { SecretStore } from "nexus-native";
import { tmdbEnrichmentEnabled } from "../config";
import type { FetchLike } from "../mediabrowser/client";
import type { MediaItem } from "../mediabrowser/media";
import type { MediaCard } from "../../sources/catalog";

export const TMDB_API_KEY_SECRET = "metadata:tmdb:api_key";

const TMDB_API_BASE = "https://api.themoviedb.org/3";

export function getTmdbApiKey(): string {
  return SecretStore.getSecret(TMDB_API_KEY_SECRET)?.trim() ?? "";
}

export function hasTmdbApiKey(): boolean {
  return Boolean(getTmdbApiKey());
}

export function saveTmdbApiKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return SecretStore.deleteSecret(TMDB_API_KEY_SECRET) && !SecretStore.getSecret(TMDB_API_KEY_SECRET);
  }
  return (
    SecretStore.setSecret(TMDB_API_KEY_SECRET, trimmed) &&
    SecretStore.getSecret(TMDB_API_KEY_SECRET) === trimmed
  );
}

export function extractTmdbId(providerIds?: Record<string, string>): string | null {
  if (!providerIds || typeof providerIds !== "object") return null;
  for (const [key, value] of Object.entries(providerIds)) {
    const lower = key.trim().toLowerCase();
    if (lower !== "tmdb" && lower !== "themoviedb") continue;
    const cleaned = typeof value === "string" ? value.trim() : "";
    if (/^\d+$/.test(cleaned) && Number(cleaned) > 0) {
      return cleaned;
    }
  }
  return null;
}

export type TmdbEnrichableItem =
  | Pick<MediaItem, "Type" | "ProviderIds" | "Genres" | "ProductionLocations">
  | Pick<MediaCard, "kind" | "providerIds" | "genres" | "productionLocations">;

export interface TmdbEnrichmentResult {
  tmdbId: string;
  mediaType: "movie" | "tv";
  genres: string[];
  productionLocations: string[];
  originalLanguage?: string;
}

interface TmdbDetailPayload {
  genres?: Array<{ id?: number; name?: string }>;
  production_countries?: Array<{ iso_3166_1?: string; name?: string }>;
  origin_country?: string[];
  original_language?: string;
}

function resolveMediaType(item: TmdbEnrichableItem): "movie" | "tv" | null {
  if ("kind" in item) {
    if (item.kind === "movie") return "movie";
    if (item.kind === "series") return "tv";
    return null;
  }
  if (item.Type === "Movie") return "movie";
  if (item.Type === "Series") return "tv";
  return null;
}

function extractLocalFields(item: TmdbEnrichableItem): {
  providerIds?: Record<string, string>;
  genres: readonly string[];
  productionLocations: readonly string[];
} {
  if ("kind" in item) {
    return {
      providerIds: item.providerIds,
      genres: item.genres ?? [],
      productionLocations: item.productionLocations ?? [],
    };
  }
  return {
    providerIds: item.ProviderIds,
    genres: item.Genres ?? [],
    productionLocations: item.ProductionLocations ?? [],
  };
}

function isBearerToken(apiKey: string): boolean {
  return apiKey.startsWith("eyJ") && apiKey.includes(".");
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = val.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export async function enrichItemFromTmdb(
  item: TmdbEnrichableItem,
  options?: {
    fetcher?: FetchLike;
    signal?: AbortSignal;
    force?: boolean;
  },
): Promise<TmdbEnrichmentResult | null> {
  if (!tmdbEnrichmentEnabled()) return null;

  const apiKey = getTmdbApiKey();
  if (!apiKey) return null;

  const mediaType = resolveMediaType(item);
  if (!mediaType) return null;

  const local = extractLocalFields(item);
  const tmdbId = extractTmdbId(local.providerIds);
  if (!tmdbId) return null;

  const hasGenres = local.genres.some((g) => typeof g === "string" && g.trim().length > 0);
  const hasLocations = local.productionLocations.some(
    (loc) => typeof loc === "string" && loc.trim().length > 0,
  );
  if (!options?.force && hasGenres && hasLocations) {
    return null;
  }

  const fetcher = options?.fetcher ?? fetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let url = `${TMDB_API_BASE}/${mediaType}/${encodeURIComponent(tmdbId)}`;
  if (isBearerToken(apiKey)) {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    url = `${url}?api_key=${encodeURIComponent(apiKey)}`;
  }

  try {
    const res = await fetcher(url, {
      method: "GET",
      headers,
      signal: options?.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as TmdbDetailPayload;
    if (!data || typeof data !== "object") return null;

    const genres = dedupeStrings(
      (Array.isArray(data.genres) ? data.genres : [])
        .map((g) => (typeof g?.name === "string" ? g.name : ""))
        .filter(Boolean),
    );

    const countryNames = (Array.isArray(data.production_countries) ? data.production_countries : [])
      .map((c) => {
        if (typeof c?.name === "string" && c.name.trim()) return c.name;
        if (typeof c?.iso_3166_1 === "string" && c.iso_3166_1.trim()) return c.iso_3166_1;
        return "";
      })
      .filter(Boolean);

    const originCountries = (Array.isArray(data.origin_country) ? data.origin_country : [])
      .filter((c): c is string => typeof c === "string" && c.trim().length > 0);

    const productionLocations = dedupeStrings([...countryNames, ...originCountries]);

    return {
      tmdbId,
      mediaType,
      genres,
      productionLocations,
      originalLanguage:
        typeof data.original_language === "string" && data.original_language.trim()
          ? data.original_language.trim()
          : undefined,
    };
  } catch {
    return null;
  }
}
