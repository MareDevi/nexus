import { expect, test } from "nsh/test";
import {
  duplicateItemIds,
  matchingPosterKey,
  posterPairKey,
  resolvePosterRestore,
} from "./posterMotion";

test("posterPairKey isolates route, section, itemId, and variant", () => {
  const homeKey = posterPairKey("home", "recent", "m1", "portrait");
  const shelf2Key = posterPairKey("home", "view:movies", "m1", "portrait");
  const libKey = posterPairKey("library", "library", "m1", "portrait");

  expect(homeKey).not.toBe(shelf2Key);
  expect(homeKey).not.toBe(libKey);
});

test("duplicateItemIds identifies repeated items in the same section", () => {
  const dupes = duplicateItemIds([{ id: "a" }, { id: "b" }, { id: "a" }, { id: "c" }]);
  expect(dupes.has("a")).toBe(true);
  expect(dupes.has("b")).toBe(false);
  expect(dupes.has("c")).toBe(false);
});

test("matchingPosterKey requires matching image URL and unchanged viewport", () => {
  const pair = {
    key: posterPairKey("home", "recent", "m1"),
    image: "https://example.invalid/poster-1.jpg",
    viewport: { width: 1280, height: 800 },
  };

  expect(matchingPosterKey(pair, pair.image, { width: 1280, height: 800 })).toBe(pair.key);
  expect(matchingPosterKey(pair, "https://example.invalid/other.jpg", { width: 1280, height: 800 })).toBeUndefined();
  expect(matchingPosterKey(pair, null, { width: 1280, height: 800 })).toBeUndefined();
  expect(matchingPosterKey(pair, pair.image, { width: 1920, height: 1080 })).toBeUndefined();
});

test("resolvePosterRestore drops shared poster when scroll offset must be restored while preserving focus target", () => {
  const pair = {
    key: posterPairKey("home", "recent", "m1"),
    image: "https://example.invalid/poster-1.jpg",
    viewport: { width: 1280, height: 800 },
  };
  const origin = { route: "home" as const, section: "recent", itemId: "m1", poster: pair };

  expect(resolvePosterRestore(origin, "library", "recent", "m1", false)).toBeUndefined();
  expect(resolvePosterRestore(origin, "home", "recent", "m1", false)).toEqual(origin);
  expect(resolvePosterRestore(origin, "home", "recent", "m1", true)).toEqual({
    route: "home",
    section: "recent",
    itemId: "m1",
  });
});
