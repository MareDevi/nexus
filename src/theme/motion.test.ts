import { signal } from "nsh";
import { expect, test } from "nsh/test";
import {
  duration,
  heroDotFillStyle,
  heroDotStyle,
  overlayMotion,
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
    expect(heroDotFillStyle(0.35)).toMatchObject({ width: "100%", transitionDuration: 0 });
    expect(posterInnerStyle(true, false)).toEqual({
      transitionProperty: "opacity",
      transitionDuration: 0,
    });
    expect(scrubTrackStyle(true)).toEqual({});

    reduceAppMotion.set(false);
    expect(heroDotFillStyle(0)).toMatchObject({ width: "0%", transitionDuration: 0 });
    expect(heroDotFillStyle(0.5)).toMatchObject({ width: "50%", transitionDuration: 120 });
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

test("overlayMotion always unmounts after visible becomes false", async () => {
  const prev = reduceAppMotion();
  try {
    reduceAppMotion.set(false);
    const visible = signal(true);
    const controls = overlayMotion(visible);
    expect(controls.mounted()).toBe(true);
    expect(controls.shown()).toBe(true);

    visible.set(false);
    expect(controls.shown()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, duration.exit + 140));
    expect(controls.mounted()).toBe(false);
  } finally {
    reduceAppMotion.set(prev);
  }
});
