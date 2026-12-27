import { Animated, createAnimatedValue, Easing, effect, reduceMotion } from "nsh";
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
  const opacity = createAnimatedValue(1);
  let previous: unknown;
  let initial = true;
  effect(() => {
    const next = key?.();
    const changed = initial || next !== previous;
    const entering = initial;
    initial = false;
    previous = next;
    if (reducedMotion()) {
      opacity.set(1);
      return;
    }
    if (!changed) {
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
