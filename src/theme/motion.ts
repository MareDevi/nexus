import { Animated, computed, createAnimatedValue, Easing, effect, reduceMotion, signal, untracked } from "nsh";
import { reduceAppMotion } from "./store";

export const duration = {
  fast: 120,
  enter: 180,
  exit: 120,
  change: 220,
  posterEnter: 320,
  posterReturn: 260,
  accent: 300,
  reveal: 35,
} as const;

export function reducedMotion() {
  return reduceAppMotion() || reduceMotion();
}

export function transition(property = "colors, opacity") {
  return {
    transitionProperty: property,
    transitionDuration: reducedMotion() ? 0 : duration.fast,
    transitionTimingFunction: "ease-out",
  } as const;
}

export function contentMotion(key?: () => unknown, animateEntry = true) {
  const opacity = createAnimatedValue(animateEntry && !untracked(reducedMotion) ? 0 : 1);
  let previous: unknown;
  let initial = true;
  let settled = true;
  effect(() => {
    const next = key?.();
    const entering = initial;
    const changed = entering ? animateEntry : next !== previous;
    initial = false;
    previous = next;
    if (reducedMotion() || !changed) {
      settled = true;
      opacity.set(1);
      return;
    }
    if (!entering && settled) opacity.set(0.72);
    settled = false;
    const animation = Animated.timing(opacity, {
      toValue: 1,
      duration: entering ? duration.enter : duration.change,
      easing: entering ? Easing.out(Easing.cubic) : Easing.inOut(Easing.quad),
    });
    let current = true;
    void animation.start(({ finished }) => {
      if (current && finished) settled = true;
    });
    return () => {
      current = false;
      animation.stop();
    };
  });
  return { opacity };
}

export const cardFeedback = {
  hover: { opacity: 0.88 },
  pressed: { opacity: 0.7, transitionDuration: 0 },
  focus: { outlineWidth: 2, outlineOffset: 2, outlineColor: "var(--ring)" },
} as const;

export function popupTransition(open: boolean) {
  return {
    transitionProperty: "opacity, transform",
    transitionDuration: reducedMotion() ? 0 : open ? duration.enter : duration.exit,
    transitionTimingFunction: open ? "ease-out" : "ease-in",
  } as const;
}

export function overlayMotion(visible: () => boolean) {
  const shown = computed(visible);
  const mounted = signal(false);
  const opacity = createAnimatedValue(0);
  const offset = opacity.interpolate({ inputRange: [0, 1], outputRange: [8, 0] });
  const upward = offset.mul(-1);
  effect(() => {
    const open = shown();
    if (reducedMotion()) {
      opacity.set(open ? 1 : 0);
      mounted.set(open);
      return;
    }
    if (!open && !untracked(mounted)) return;
    if (open) mounted.set(true);
    const animation = Animated.timing(opacity, {
      toValue: open ? 1 : 0,
      duration: open ? duration.enter : duration.exit,
      easing: open ? Easing.out(Easing.cubic) : Easing.in(Easing.quad),
    });
    let current = true;
    void animation.start(({ finished }) => {
      if (current && finished && !open && !shown()) mounted.set(false);
    });
    return () => {
      current = false;
      animation.stop();
    };
  });
  return {
    mounted,
    shown,
    style: (edge: "top" | "bottom") => ({
      opacity,
      transform: [{ translateY: edge === "top" ? upward : offset }],
      pointerEvents: shown() ? "auto" as const : "none" as const,
    }),
  };
}
