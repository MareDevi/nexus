import { expect, test } from "nsh/test";
import { autoLoadThreshold, shouldAutoLoadMore } from "./scrollPagination";

test("shouldAutoLoadMore triggers only when idle with cursor near bottom", () => {
  const threshold = autoLoadThreshold(270, 800);
  expect(threshold).toBeGreaterThanOrEqual(400);

  // Near bottom: content 2000, viewport 800, offset 900 -> remaining 300 <= threshold
  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 900 }, contentSize: { width: 1200, height: 2000 }, size: { width: 1200, height: 800 } },
      { cursor: "50", status: "idle" },
      threshold,
    ),
  ).toBe(true);

  // Far from bottom: remaining 900 > threshold
  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 300 }, contentSize: { width: 1200, height: 2000 }, size: { width: 1200, height: 800 } },
      { cursor: "50", status: "idle" },
      threshold,
    ),
  ).toBe(false);

  // Loading or failed or no cursor must not auto-trigger
  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 1200 }, contentSize: { width: 1200, height: 2000 }, size: { width: 1200, height: 800 } },
      { cursor: "50", status: "loading" },
      threshold,
    ),
  ).toBe(false);

  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 1200 }, contentSize: { width: 1200, height: 2000 }, size: { width: 1200, height: 800 } },
      { cursor: "50", status: "failed" },
      threshold,
    ),
  ).toBe(false);

  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 1200 }, contentSize: { width: 1200, height: 2000 }, size: { width: 1200, height: 800 } },
      { cursor: null, status: "idle" },
      threshold,
    ),
  ).toBe(false);

  // Unmeasured layout must not auto-trigger
  expect(
    shouldAutoLoadMore(
      { offset: { x: 0, y: 0 }, contentSize: { width: 0, height: 0 }, size: { width: 0, height: 0 } },
      { cursor: "50", status: "idle" },
      threshold,
    ),
  ).toBe(false);
});
