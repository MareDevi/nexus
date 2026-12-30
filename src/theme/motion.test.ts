import { Animated, createAnimatedValue, signal } from "nsh";
import { expect, test } from "nsh/test";
import {
  animateLocalLayout,
  dialogPanelMotion,
  duration,
  heroDotFillStyle,
  heroDotStyle,
  motionOffset,
  navMotionStyle,
  overlayMotion,
  posterInnerStyle,
  reducedMotion,
  scrubTrackStyle,
  scrollHeroMotion,
  scrollNavMotion,
  shakeMotion,
  springs,
  transition,
} from "./motion";
import {
  AMBIENT_GLOW_WGSL,
  canRenderMotionShader,
  SKELETON_SHIMMER_WGSL,
} from "./shaders";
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

test("effects springs never overshoot and spatial springs settle promptly", () => {
  for (const [name, config] of Object.entries(springs.effects)) {
    const samples = Animated.sampleSpring({ ...config, from: 0, toValue: 1 }, 60);
    const maxVal = Math.max(...samples);
    const settledAt = samples.findIndex((v) => Math.abs(v - 1) <= 0.01);
    expect(maxVal).toBeLessThanOrEqual(1.005);
    expect(settledAt).toBeGreaterThan(0);
    expect(settledAt).toBeLessThanOrEqual(27);
    expect(name.length).toBeGreaterThan(0);
  }

  for (const [name, config] of Object.entries(springs.spatial)) {
    const samples = Animated.sampleSpring({ ...config, from: 0, toValue: 1 }, 60);
    const last = samples[samples.length - 1] ?? 0;
    const settledAt = samples.findIndex((v, i) =>
      Math.abs(v - 1) <= 0.01 && samples.slice(i).every((tail) => Math.abs(tail - 1) <= 0.015),
    );
    expect(Math.abs(last - 1)).toBeLessThanOrEqual(0.02);
    expect(settledAt).toBeGreaterThan(0);
    expect(settledAt).toBeLessThanOrEqual(40);
    expect(name.length).toBeGreaterThan(0);
  }
});

test("animateLocalLayout skips when reducedMotion is enabled and passes physical spring otherwise", () => {
  const prev = reduceAppMotion();
  const calls: unknown[] = [];
  const fakeNode = {
    animateLayout: (t?: unknown) => {
      calls.push(t);
    },
  };
  try {
    reduceAppMotion.set(true);
    animateLocalLayout(fakeNode);
    expect(calls.length).toBe(0);

    reduceAppMotion.set(false);
    animateLocalLayout(fakeNode);
    expect(calls.length).toBe(1);
    expect(calls[0]).toMatchObject({
      type: "spring",
      stiffness: springs.spatial.gentle.stiffness,
      damping: springs.spatial.gentle.damping,
      mass: springs.spatial.gentle.mass,
    });
  } finally {
    reduceAppMotion.set(prev);
  }
});

test("scrollNavMotion, scrollHeroMotion, navMotionStyle and shakeMotion construct valid native nodes", () => {
  const prev = reduceAppMotion();
  try {
    const scrollY = createAnimatedValue(0);
    const nav = scrollNavMotion(scrollY, 64);
    const hero = scrollHeroMotion(scrollY, () => 600, 64);
    expect(nav.navBgOpacity).toBeDefined();
    expect(nav.navTranslateY).toBeDefined();
    expect(hero.backdropTranslateY).toBeDefined();
    expect(hero.backdropScale).toBeDefined();
    expect(hero.backdropOpacity).toBeDefined();

    reduceAppMotion.set(true);
    expect(navMotionStyle(nav.navTranslateY, nav.navBgOpacity).transform).toEqual([]);
    expect(navMotionStyle(nav.navTranslateY, nav.navBgOpacity).bgOpacity).toBeUndefined();

    reduceAppMotion.set(false);
    expect(navMotionStyle(nav.navTranslateY, nav.navBgOpacity).transform.length).toBe(1);
    expect(navMotionStyle(nav.navTranslateY, nav.navBgOpacity).bgOpacity).toBe(nav.navBgOpacity);

    const shake = shakeMotion();
    shake.trigger();
    expect(shake.style.transform.length).toBeGreaterThan(0);
  } finally {
    reduceAppMotion.set(prev);
  }
});

test("motion shaders disable under reducedMotion and avoid WGSL negative pow UB", () => {
  const prev = reduceAppMotion();
  try {
    reduceAppMotion.set(true);
    expect(canRenderMotionShader()).toBe(false);
    expect(AMBIENT_GLOW_WGSL).toContain("fn shade(uv: vec2f) -> vec4f");
    expect(SKELETON_SHIMMER_WGSL).toContain("fn shade(uv: vec2f) -> vec4f");
    expect(SKELETON_SHIMMER_WGSL).not.toContain("pow(");
    expect(motionOffset.navHeight).toBeGreaterThanOrEqual(76);
    const panel = dialogPanelMotion(() => false);
    expect("opacity" in panel.style()).toBe(false);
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
    await new Promise((resolve) => setTimeout(resolve, 680));
    expect(controls.mounted()).toBe(false);
  } finally {
    reduceAppMotion.set(prev);
  }
});
