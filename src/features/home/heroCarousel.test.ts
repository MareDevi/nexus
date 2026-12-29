import { expect, test } from "nsh/test";
import { createHeroCarouselController, HERO_CAROUSEL_INTERVAL_MS } from "./heroCarousel";

test("hero carousel advances after interval and resets progress on manual selection", () => {
  let advances = 0;
  const ctrl = createHeroCarouselController({
    intervalMs: HERO_CAROUSEL_INTERVAL_MS,
    onAdvance: () => {
      advances += 1;
    },
  });

  ctrl.setItemCount(3);
  ctrl.tick(4000);
  expect(ctrl.progress()).toBeCloseTo(0.5, 2);
  expect(advances).toBe(0);

  ctrl.reset();
  expect(ctrl.progress()).toBe(0);

  ctrl.tick(8000);
  expect(advances).toBe(1);
  expect(ctrl.progress()).toBe(0);
});

test("hero carousel pauses on hover, scroll away, blur, or single item", () => {
  let advances = 0;
  const ctrl = createHeroCarouselController({
    intervalMs: 8000,
    onAdvance: () => {
      advances += 1;
    },
  });

  ctrl.setItemCount(1);
  ctrl.tick(10000);
  expect(advances).toBe(0);

  ctrl.setItemCount(4);
  ctrl.setHovered(true);
  ctrl.tick(10000);
  expect(advances).toBe(0);

  ctrl.setHovered(false);
  ctrl.setScrolledAway(true);
  ctrl.tick(10000);
  expect(advances).toBe(0);

  ctrl.setScrolledAway(false);
  ctrl.setFocused(false);
  ctrl.tick(10000);
  expect(advances).toBe(0);

  ctrl.setFocused(true);
  ctrl.tick(8000);
  expect(advances).toBe(1);
});
