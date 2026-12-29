import { expect, test } from "nsh/test";
import {
  multiServerBrowseEnabled,
  setMultiServerBrowseEnabled,
  setTmdbEnrichmentEnabled,
  tmdbEnrichmentEnabled,
} from "../config";
import type { FetchLike } from "../mediabrowser/client";
import {
  enrichItemFromTmdb,
  getTmdbApiKey,
  hasTmdbApiKey,
  saveTmdbApiKey,
} from "./tmdb";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("TMDB enrichment defaults to OFF, is not enabled by multiServerBrowseEnabled, and makes zero network requests", async () => {
  const prevMulti = multiServerBrowseEnabled();
  const prevTmdb = tmdbEnrichmentEnabled();
  const prevKey = getTmdbApiKey();
  let calls = 0;

  const fetcher: FetchLike = async () => {
    calls += 1;
    return jsonResponse({});
  };

  try {
    setTmdbEnrichmentEnabled(false);
    expect(saveTmdbApiKey("tmdb-test-key-123")).toBe(true);
    expect(hasTmdbApiKey()).toBe(true);

    // Enabling multi-server browse must NOT turn on TMDB enrichment
    setMultiServerBrowseEnabled(true);
    expect(tmdbEnrichmentEnabled()).toBe(false);

    const res = await enrichItemFromTmdb(
      {
        Type: "Movie",
        ProviderIds: { Tmdb: "550" },
      },
      { fetcher },
    );
    expect(res).toBeNull();
    expect(calls).toBe(0);
  } finally {
    setMultiServerBrowseEnabled(prevMulti);
    setTmdbEnrichmentEnabled(prevTmdb);
    saveTmdbApiKey(prevKey);
  }
});

test("TMDB enrichment makes zero network requests when credentials are missing", async () => {
  const prevTmdb = tmdbEnrichmentEnabled();
  const prevKey = getTmdbApiKey();
  let calls = 0;

  const fetcher: FetchLike = async () => {
    calls += 1;
    return jsonResponse({});
  };

  try {
    setTmdbEnrichmentEnabled(true);
    expect(saveTmdbApiKey("")).toBe(true);
    expect(hasTmdbApiKey()).toBe(false);

    const res = await enrichItemFromTmdb(
      {
        Type: "Series",
        ProviderIds: { Tmdb: "1399" },
      },
      { fetcher },
    );
    expect(res).toBeNull();
    expect(calls).toBe(0);
  } finally {
    setTmdbEnrichmentEnabled(prevTmdb);
    saveTmdbApiKey(prevKey);
  }
});

test("TMDB enrichment fetches /3/movie/{id} and /3/tv/{id}, skips sufficient local metadata, and degrades gracefully on HTTP error", async () => {
  const prevTmdb = tmdbEnrichmentEnabled();
  const prevKey = getTmdbApiKey();
  const requestedUrls: string[] = [];

  const fetcher: FetchLike = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).includes("/3/movie/129")) {
      return jsonResponse({
        genres: [{ id: 16, name: "Animation" }, { id: 14, name: "Fantasy" }],
        production_countries: [{ iso_3166_1: "JP", name: "Japan" }],
        original_language: "ja",
      });
    }
    if (String(url).includes("/3/tv/31910")) {
      return jsonResponse({
        genres: [{ id: 16, name: "Animation" }],
        origin_country: ["JP"],
        original_language: "ja",
      });
    }
    return jsonResponse({ status_message: "Not Found" }, 404);
  };

  try {
    setTmdbEnrichmentEnabled(true);
    expect(saveTmdbApiKey("tmdb-key-abc")).toBe(true);

    // Local metadata already has both genres and productionLocations → skip network
    const skipped = await enrichItemFromTmdb(
      {
        Type: "Movie",
        ProviderIds: { Tmdb: "129" },
        Genres: ["Animation"],
        ProductionLocations: ["Japan"],
      },
      { fetcher },
    );
    expect(skipped).toBeNull();
    expect(requestedUrls).toHaveLength(0);

    // Missing productionLocations → fetches /3/movie/129
    const movieRes = await enrichItemFromTmdb(
      {
        Type: "Movie",
        ProviderIds: { Tmdb: "129" },
        Genres: ["Animation"],
      },
      { fetcher },
    );
    expect(movieRes).toEqual({
      tmdbId: "129",
      mediaType: "movie",
      genres: ["Animation", "Fantasy"],
      productionLocations: ["Japan"],
      originalLanguage: "ja",
    });
    expect(requestedUrls[0]).toContain("/3/movie/129");

    // Series missing both → fetches /3/tv/31910
    const tvRes = await enrichItemFromTmdb(
      {
        kind: "series",
        providerIds: { tmdb: "31910" },
      },
      { fetcher },
    );
    expect(tvRes).toEqual({
      tmdbId: "31910",
      mediaType: "tv",
      genres: ["Animation"],
      productionLocations: ["JP"],
      originalLanguage: "ja",
    });
    expect(requestedUrls[1]).toContain("/3/tv/31910");

    // HTTP 404 degrades gracefully to null
    const failedRes = await enrichItemFromTmdb(
      {
        Type: "Movie",
        ProviderIds: { Tmdb: "9999999" },
      },
      { fetcher },
    );
    expect(failedRes).toBeNull();
  } finally {
    setTmdbEnrichmentEnabled(prevTmdb);
    saveTmdbApiKey(prevKey);
  }
});
