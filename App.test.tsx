import { t } from "nsh/i18n";
import { expect, open, test } from "nsh/test";

test("opens app, opens settings dialog without leaving screen, and can open add-server dialog", async () => {
  const app = await open("./App.tsx");
  const initialTexts = app.texts();

  if (initialTexts.includes(t("source.choose"))) {
    await app.press(t("source.add"));
    expect(app.texts()).toContain(t("source.addEmby"));
    expect(app.texts()).toContain(t("source.typeEmby"));
    expect(app.texts()).toContain(t("source.typeJellyfin"));
    await app.press(t("common.cancel"));

    await app.press(t("common.settings"));
    expect(app.texts()).toContain(t("common.colors"));
    expect(app.texts()).toContain(t("common.diagnostics"));
    await app.press(t("common.close"));
    expect(app.texts()).toContain(t("source.choose"));
  } else {
    expect(initialTexts).toContain(t("common.home"));
    expect(initialTexts).toContain(t("common.library"));
    expect(initialTexts).toContain(t("common.favorites"));

    await app.press(t("common.appSettings"));
    expect(app.texts()).toContain(t("common.colors"));
    expect(app.texts()).toContain(t("common.diagnostics"));
    await app.press(t("common.close"));
    expect(app.texts()).toContain(t("common.home"));
  }
});

test("compact diagnostics panel inside settings dialog lists events and previews report", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes(t("source.choose")) ? t("common.settings") : t("common.appSettings"));
  await app.press(t("common.diagnostics"));
  await app.waitFor(t("diagnostics.exportReport"));
  await app.waitFor(t("diagnostics.event.app_start"));
  await app.press(t("diagnostics.exportReport"));
  await app.waitFor(t("diagnostics.saveToDevice"));
  await app.press(t("common.back"));
  await app.waitFor(t("diagnostics.exportReport"));
  await app.press(t("common.appearance"));
  expect(app.texts()).toContain(t("common.colors"));
});

test("settings dialog exposes playback/subtitle config and third-party tracker sync sections", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes(t("source.choose")) ? t("common.settings") : t("common.appSettings"));

  await app.press(t("common.playback"));
  expect(app.texts()).toContain(t("settings.hwdec"));
  expect(app.texts()).toContain(t("settings.autoPlayNext"));
  expect(app.texts()).toContain(t("settings.mpvConfigDir"));

  await app.press(t("common.trackers"));
  expect(app.texts()).toContain(t("settings.autoSyncOnThreshold"));
  expect(app.texts()).toContain("Bangumi");
  expect(app.texts()).toContain("AniList");
  expect(app.texts()).toContain("MyAnimeList");
});
