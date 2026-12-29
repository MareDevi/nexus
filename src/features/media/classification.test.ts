import { expect, test } from "nsh/test";
import type { MediaSource } from "../../lib/mediabrowser/media";
import { classifyWork, matchesSameFileFilter } from "./classification";

test("classifies Japanese animation series as series + animation + anime", () => {
  const res = classifyWork({
    kind: "series",
    genres: ["Animation", "Fantasy"],
    productionLocations: ["Japan"],
  });
  expect(res.source).toBe("metadata");
  expect(res.categories).toEqual(["series", "animation", "anime"]);
  expect(res.needsMetadataEnrichment).toBe(false);
});

test("classifies Japanese theatrical anime movie as movies + animation + movie-jp-kr without anime", () => {
  const res = classifyWork({
    kind: "movie",
    genres: ["Animation", "Drama"],
    tags: ["anime"],
    productionLocations: ["Japan"],
  });
  expect(res.source).toBe("metadata");
  expect(res.categories).toContain("movies");
  expect(res.categories).toContain("animation");
  expect(res.categories).toContain("movie-jp-kr");
  expect(res.categories).not.toContain("anime");
});

test("detects variety shows from English and Chinese genres/tags", () => {
  const enShow = classifyWork({
    kind: "series",
    genres: ["Reality", "Game Show"],
    productionLocations: ["South Korea"],
  });
  expect(enShow.categories).toContain("series");
  expect(enShow.categories).toContain("variety");

  const zhShow = classifyWork({
    kind: "series",
    tags: ["脱口秀", "综艺"],
    productionLocations: ["China"],
  });
  expect(zhShow.categories).toContain("variety");
});

test("co-production movie matches multiple regions and counts once in movies", () => {
  const res = classifyWork({
    kind: "movie",
    genres: ["Action"],
    productionLocations: ["China", "Japan"],
  });
  expect(res.categories).toContain("movie-cn");
  expect(res.categories).toContain("movie-jp-kr");
  expect(res.categories.filter((c) => c === "movies")).toHaveLength(1);
});

test("priority order: manual override > verified metadata > library mapping, and library name only suggests", () => {
  // Library name suggests anime, but verified metadata says Western live-action movie
  const metaWins = classifyWork({
    kind: "movie",
    genres: ["Sci-Fi"],
    productionLocations: ["United States"],
    libraryName: "日漫 新番 4K",
    libraryMappedCategories: ["series", "animation", "anime"],
  });
  expect(metaWins.source).toBe("metadata");
  expect(metaWins.categories).toEqual(["movies", "movie-western"]);
  expect(metaWins.suggestedCategories).toContain("animation");
  expect(metaWins.suggestedCategories).toContain("movie-jp-kr");

  // Manual override beats verified metadata and library mapping
  const manualWins = classifyWork({
    kind: "movie",
    genres: ["Sci-Fi"],
    productionLocations: ["United States"],
    libraryMappedCategories: ["movies", "movie-cn"],
    manualCategories: ["movies", "variety", "movies"],
  });
  expect(manualWins.source).toBe("manual");
  expect(manualWins.categories).toEqual(["movies", "variety"]);
  expect(manualWins.needsMetadataEnrichment).toBe(false);

  // When verified metadata is absent, library mapping applies
  const mapWins = classifyWork({
    kind: "series",
    libraryName: "新番 4K",
    libraryMappedCategories: ["series", "animation", "anime"],
  });
  expect(mapWins.source).toBe("library-map");
  expect(mapWins.categories).toEqual(["series", "animation", "anime"]);
  expect(mapWins.suggestedCategories).toContain("anime");
  expect(mapWins.needsMetadataEnrichment).toBe(true);

  // Library name alone without mapping does NOT silently assign categories
  const hintOnly = classifyWork({
    kind: "series",
    libraryName: "综艺 4K",
  });
  expect(hintOnly.source).toBe("default");
  expect(hintOnly.categories).toEqual(["series"]);
  expect(hintOnly.suggestedCategories).toContain("variety");
  expect(hintOnly.needsMetadataEnrichment).toBe(true);
});

test("matchesSameFileFilter enforces single-file satisfaction and pending-check on missing sources", () => {
  const splitSources: MediaSource[] = [
    {
      Id: "src-4k-en",
      MediaStreams: [
        { Index: 0, Type: "Video", Height: 2160, VideoRange: "HDR10" },
        { Index: 1, Type: "Audio", Language: "eng", DisplayTitle: "English TrueHD" },
      ],
    },
    {
      Id: "src-1080p-zh",
      MediaStreams: [
        { Index: 0, Type: "Video", Height: 1080, VideoRange: "SDR" },
        { Index: 1, Type: "Audio", Language: "chi", DisplayTitle: "国语 AAC" },
      ],
    },
  ];

  // 4K original + 1080p Mandarin on two separate files MUST return no-match for 4K + Mandarin
  expect(
    matchesSameFileFilter(splitSources, { minHeight: 2160, audioLanguage: "zh" }),
  ).toBe("no-match");

  // Single file with 4K + Mandarin returns match
  const combinedSource: MediaSource[] = [
    ...splitSources,
    {
      Id: "src-4k-zh",
      MediaStreams: [
        { Index: 0, Type: "Video", Height: 2160, VideoRange: "HDR10" },
        { Index: 1, Type: "Audio", Language: "zho", Title: "Mandarin" },
        { Index: 2, Type: "Subtitle", Language: "chs", DisplayTitle: "简体中文" },
      ],
    },
  ];
  expect(
    matchesSameFileFilter(combinedSource, {
      minHeight: 2160,
      audioLanguage: "mandarin",
      subtitleLanguage: "zh",
      hdrOnly: true,
    }),
  ).toBe("match");

  // Missing MediaSources or missing MediaStreams returns pending-check
  expect(matchesSameFileFilter(undefined, { minHeight: 2160 })).toBe("pending-check");
  expect(matchesSameFileFilter([], { minHeight: 2160 })).toBe("pending-check");
  expect(matchesSameFileFilter([{ Id: "src-empty" }], { minHeight: 2160 })).toBe("pending-check");
});
