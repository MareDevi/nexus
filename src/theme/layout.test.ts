import { expect, test } from "nsh/test";
import { heroBannerHeight } from "./layout";

test("heroBannerHeight enforces 580px floor and scales at 62% of viewport height", () => {
  expect(heroBannerHeight(700)).toBe(580);
  expect(heroBannerHeight(900)).toBe(580);
  expect(heroBannerHeight(1080)).toBe(670);
  expect(heroBannerHeight(1440)).toBe(893);
});
