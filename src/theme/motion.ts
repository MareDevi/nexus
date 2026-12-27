import { Animated, createAnimatedValue, Easing, effect, reduceMotion, untracked } from "nsh";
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
