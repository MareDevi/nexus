import { Animated, computed, createAnimatedValue, Easing, effect, reduceMotion, signal, untracked } from "nsh";
import { reduceAppMotion } from "./store";

const duration = { fast: 120, enter: 180, exit: 120, change: 220 } as const;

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

export function contentMotion(key?: () => unknown) {
  const opacity = createAnimatedValue(untracked(reducedMotion) ? 1 : 0);
  let previous: unknown;
  let initial = true;
  effect(() => {
    const next = key?.();
    const changed = initial || next !== previous;
    const entering = initial;
    initial = false;
    previous = next;
    if (reducedMotion() || !changed) {
      opacity.set(1);
      return;
    }
    opacity.set(entering ? 0 : 0.72);
    const animation = Animated.timing(opacity, {
      toValue: 1,
      duration: entering ? duration.enter : duration.change,
      easing: entering ? Easing.out(Easing.cubic) : Easing.inOut(Easing.quad),
    });
    void animation.start();
    return () => animation.stop();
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
