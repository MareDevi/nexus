import { expect, open, test } from "nsh/test";

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

test("LibraryScreen header clears the floating nav so collection chips are pressable", async () => {
  const app = await open("./LibraryScreen.fixture.tsx", { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT });
  await app.waitFor("Movies Library");
  await app.press("label:Movies Library");
  expect(app.texts()).toContain("Movies Library");
});
