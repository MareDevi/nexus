import { expect, test } from "nsh/test";
import { resolveBackdropImageUrl } from "../../lib/mediabrowser/media";
import {
  resolveDetailTarget,
  resolveInitialEpisodeSelection,
} from "./episodeDetailTarget";

test("resolveDetailTarget redirects Episode with SeriesId to parent Series and preserves focusEpisodeId", () => {
  expect(
    resolveDetailTarget("ep-205", {
      Id: "ep-205",
      Type: "Episode",
      SeriesId: "series-1",
    }),
  ).toEqual({
    targetId: "series-1",
    focusEpisodeId: "ep-205",
  });

  expect(
    resolveDetailTarget("movie-1", {
      Id: "movie-1",
      Type: "Movie",
    }),
  ).toEqual({
    targetId: "movie-1",
    focusEpisodeId: null,
  });
});

test("resolveInitialEpisodeSelection focuses requested episode and its season before falling back to first unplayed", () => {
  const episodes = [
    { Id: "ep-101", Name: "S1E1", Type: "Episode", ParentIndexNumber: 1, UserData: { Played: true } },
    { Id: "ep-102", Name: "S1E2", Type: "Episode", ParentIndexNumber: 1, UserData: { Played: false } },
    { Id: "ep-201", Name: "S2E1", Type: "Episode", ParentIndexNumber: 2, UserData: { Played: false } },
  ];

  const focused = resolveInitialEpisodeSelection(episodes, "ep-201", null, null);
  expect(focused.activeSeason).toBe(2);
  expect(focused.activeEpisode?.Id).toBe("ep-201");

  const manual = resolveInitialEpisodeSelection(episodes, "ep-201", 1, "ep-101");
  expect(manual.activeSeason).toBe(1);
  expect(manual.activeEpisode?.Id).toBe("ep-101");

  const fallback = resolveInitialEpisodeSelection(episodes, null, null, null);
  expect(fallback.activeSeason).toBe(1);
  expect(fallback.activeEpisode?.Id).toBe("ep-102");
});

test("resolveBackdropImageUrl falls back to ParentBackdropItemId and ParentBackdropImageTags for episodes", () => {
  const url = resolveBackdropImageUrl(
    "https://emby.example.com",
    {
      Id: "ep-205",
      ParentBackdropItemId: "series-1",
      ParentBackdropImageTags: ["tag-abc"],
    },
    1920,
    "emby",
  );
  expect(url).toContain("/Items/series-1/Images/Backdrop");
  expect(url).toContain("tag=tag-abc");
});
