import { t } from "nsh/i18n";
import { expect, open, test } from "nsh/test";

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;

test("FloatingNav hides Music unless showMusic is enabled", async () => {
  const app = await open("./MusicScreen.fixture.tsx", {
    width: VIEWPORT_WIDTH,
    height: VIEWPORT_HEIGHT,
  });
  expect(app.texts()).not.toContain(t("common.music"));
  await app.press("toggle-music");
  expect(app.texts()).toContain(t("common.music"));
});

test("MusicScreen renders subtabs, empty state, and album grid", async () => {
  const app = await open("./MusicScreen.fixture.tsx", {
    width: VIEWPORT_WIDTH,
    height: VIEWPORT_HEIGHT,
  });
  const initial = app.texts();
  expect(initial).toContain(t("music.albums"));
  expect(initial).toContain(t("music.artists"));
  expect(initial).toContain(t("music.tracks"));
  expect(initial).toContain(t("music.playlists"));
  expect(initial).toContain(t("common.favorites"));
  expect(initial).toContain(t("music.noMusicLibraries"));

  await app.press("seed-albums");
  const seeded = app.texts();
  expect(seeded).toContain("Test Album");
  expect(seeded).not.toContain(t("music.noMusicLibraries"));
});
