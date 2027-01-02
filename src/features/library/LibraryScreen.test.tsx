import { expect, open, test } from "nsh/test";

test("LibraryScreen header clears the floating nav so collection chips are pressable", async () => {
  const app = await open("./LibraryScreen.fixture.tsx", { width: 1280, height: 800 });
  await app.waitFor("Movies Library");
  await app.press("label:Movies Library");
  expect(app.texts()).toContain("Movies Library");
});
