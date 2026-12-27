import { expect, test } from "nsh/test";
import {
  heroDotStyle,
  posterInnerStyle,
  reducedMotion,
  scrubTrackStyle,
  transition,
} from "./motion";
import { reduceAppMotion } from "./store";

test("reducedMotion zeroes transition durations and suppresses transform offsets", () => {
  const prev = reduceAppMotion();
  try {
    reduceAppMotion.set(true);
    expect(reducedMotion()).toBe(true);
    expect(transition().transitionDuration).toBe(0);
    expect(heroDotStyle(true).transitionDuration).toBe(0);
    expect(posterInnerStyle(true, false)).toEqual({
      transitionProperty: "opacity",
      transitionDuration: 0,
    });
    expect(scrubTrackStyle(true)).toEqual({});

    reduceAppMotion.set(false);
    expect(posterInnerStyle(true, false)).toMatchObject({
      transform: [{ translateY: -3 }, { scale: 1.025 }],
    });
    expect(posterInnerStyle(true, true)).toMatchObject({
      transform: [{ translateY: 0 }, { scale: 0.98 }],
      transitionDuration: 0,
    });
  } finally {
    reduceAppMotion.set(prev);
  }
});
