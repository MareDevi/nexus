import { t } from "nsh/i18n";
import { expect, open, test } from "nsh/test";

test("FloatingNav pureMusicOnly renders only the Music tab", async () => {
  const app = await open("./FloatingNav.fixture.tsx", { width: 1280, height: 720 });
  const pure = app.texts();
  expect(pure).toContain(t("common.music"));
  expect(pure).not.toContain(t("common.home"));
  expect(pure).not.toContain(t("common.library"));
  expect(pure).not.toContain(t("common.favorites"));

  await app.press("toggle-pure");
  const normal = app.texts();
  expect(normal).toContain(t("common.home"));
  expect(normal).toContain(t("common.library"));
  expect(normal).toContain(t("common.music"));
  expect(normal).toContain(t("common.favorites"));
});
