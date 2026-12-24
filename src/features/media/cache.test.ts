import { expect, test } from "nsh/test";
import { LruSwrCache, parseJsonSafe } from "./cache";

test("LruSwrCache tracks staleness and evicts least-recently-used entries", () => {
  const cache = new LruSwrCache<string>(2, 30_000);
  cache.set("a", "first", 1_000);
  cache.set("b", "second", 2_000);

  expect(cache.isStale("a", 15_000)).toBe(false);
  expect(cache.isStale("a", 31_000)).toBe(true);

  // Touch "a" so "b" becomes least recently used
  expect(cache.get("a")?.data).toBe("first");
  cache.set("c", "third", 3_000);

  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")?.data).toBe("first");
  expect(cache.get("c")?.data).toBe("third");
});

test("parseJsonSafe returns null for empty or malformed JSON", () => {
  expect(parseJsonSafe("")).toBeNull();
  expect(parseJsonSafe("{broken")).toBeNull();
  expect(parseJsonSafe('{"ok":true}')).toEqual({ ok: true });
});
