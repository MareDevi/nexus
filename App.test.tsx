import { t } from "nsh/i18n";
import { expect, open, test } from "nsh/test";

test("opens app, navigates to full-page settings and returns cleanly, and opens add-server dialog", async () => {
  const app = await open("./App.tsx");
  const initialTexts = app.texts();

  if (initialTexts.includes(t("source.choose"))) {
    await app.press(t("source.add"));
    expect(app.texts()).toContain(t("source.addEmby"));
    expect(app.texts()).toContain(t("source.typeEmby"));
    expect(app.texts()).toContain(t("source.typeJellyfin"));
    await app.press(t("common.cancel"));

    await app.press(t("common.settings"));
    expect(app.texts()).toContain(t("settings.navAppearance"));
    expect(app.texts()).toContain(t("settings.navDiagnostics"));
    await app.press(t("common.back"));
    expect(app.texts()).toContain(t("source.choose"));
  } else {
    expect(initialTexts).toContain(t("common.home"));
    expect(initialTexts).toContain(t("common.library"));
    expect(initialTexts).toContain(t("common.favorites"));

    await app.press(t("common.appSettings"));
    expect(app.texts()).toContain(t("settings.navAppearance"));
    expect(app.texts()).toContain(t("settings.navDiagnostics"));
    await app.press(t("common.back"));
    expect(app.texts()).toContain(t("common.home"));
  }
});

test("diagnostics section inside full-page settings lists events, inspects details, and previews export", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes(t("source.choose")) ? t("common.settings") : t("common.appSettings"));
  await app.press(t("settings.navDiagnostics"));
  await app.waitFor(t("diagnostics.exportReport"));
  await app.waitFor(t("diagnostics.event.app_start"));
  await app.press(t("diagnostics.exportReport"));
  await app.waitFor(t("diagnostics.saveToDevice"));
  await app.press(`${t("common.back")} >> nth=1`);
  await app.waitFor(t("diagnostics.exportReport"));
  await app.press(t("settings.navAppearance"));
  expect(app.texts()).toContain(t("settings.colorSchemes"));
});

test("full-page settings separates playback, shaders, RIFE, and collapsible tracker sections", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes(t("source.choose")) ? t("common.settings") : t("common.appSettings"));

  await app.press(t("settings.navPlayback"));
  expect(app.texts()).toContain(t("settings.hwdec"));
  expect(app.texts()).toContain(t("settings.separateWindow"));
  expect(app.texts()).toContain(t("settings.autoPlayNext"));
  expect(app.texts()).toContain(t("settings.mpvConfigDir"));

  await app.press(t("settings.navShaders"));
  expect(app.texts()).toContain(t("shaders.builtinGroup"));

  await app.press(t("settings.navRife"));
  expect(app.texts()).toContain(t("rife.probe"));

  await app.press(t("settings.navTrackers"));
  expect(app.texts()).toContain(t("settings.autoSyncOnThreshold"));
  expect(app.texts()).toContain("Bangumi");
  expect(app.texts()).toContain("AniList");
  expect(app.texts()).toContain("MyAnimeList");
});
