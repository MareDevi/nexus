import { expect, test } from "nsh/test";
import { gridSkeletonCount, shelfSkeletonCount } from "./MediaSkeletons";
import { mediaLayout } from "../../theme/media";

test("shelfSkeletonCount fills viewport width with at least one trailing card", () => {
  const narrow = shelfSkeletonCount(720, mediaLayout.poster.portrait);
  const wide = shelfSkeletonCount(1920, mediaLayout.poster.portrait);
  expect(narrow).toBeGreaterThanOrEqual(4);
  expect(wide).toBeGreaterThan(narrow);
  expect(wide).toBeGreaterThanOrEqual(9);
});

test("gridSkeletonCount adapts to viewport columns and fills at least two rows up to cap", () => {
  const desktop = gridSkeletonCount(1440, 900, 180);
  const ultrawide = gridSkeletonCount(2560, 1440, 180);
  expect(desktop).toBeGreaterThanOrEqual(12);
  expect(desktop).toBeLessThanOrEqual(24);
  expect(ultrawide).toBe(24);
});
