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
  pauseFeedback: 420,
} as const;

export const motionOffset = {
  edge: 8,
  reveal: 6,
  heroForeground: 12,
  heroBackground: 6,
  posterHoverY: -3,
  posterHoverScale: 1.025,
  posterPressScale: 0.98,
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

export function staggeredReveal(count: number, animate = true) {
  const groups = Math.min(3, Math.max(1, count));
  const shouldAnimate = animate && !untracked(reducedMotion);
  const opacities = Array.from({ length: groups }, () => createAnimatedValue(shouldAnimate ? 0 : 1));
  const offsets = opacities.map((value) =>
    value.interpolate({ inputRange: [0, 1], outputRange: [motionOffset.reveal, 0] }),
  );
  let ran = !shouldAnimate;
  effect(() => {
    if (reducedMotion() || ran) {
      ran = true;
      for (const value of opacities) value.set(1);
      return;
    }
    ran = true;
    const animations = opacities.map((value) =>
      Animated.timing(value, {
        toValue: 1,
        duration: duration.enter,
        easing: Easing.out(Easing.cubic),
      }),
    );
    const composite = Animated.stagger(duration.reveal, animations);
    void composite.start();
    return () => {
      composite.stop();
    };
  });
  return {
    group: (index: number) => {
      const i = Math.min(groups - 1, Math.max(0, index));
      return {
        opacity: opacities[i],
        transform: [{ translateY: offsets[i] }],
      };
    },
  };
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
  const offset = opacity.interpolate({ inputRange: [0, 1], outputRange: [motionOffset.edge, 0] });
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
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const finishClose = () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (current && !open && !shown()) {
        opacity.set(0);
        mounted.set(false);
      }
    };
    if (!open) {
      fallbackTimer = setTimeout(finishClose, duration.exit + 80);
    }
    void animation.start(() => {
      finishClose();
    });
    return () => {
      current = false;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      animation.stop();
    };
  });
  return {
    mounted,
    shown,
    style: (edge: "top" | "bottom" | "right") => ({
      opacity,
      transform:
        edge === "right"
          ? [{ translateX: offset }]
          : [{ translateY: edge === "top" ? upward : offset }],
      pointerEvents: shown() ? "auto" as const : "none" as const,
    }),
  };
}

export function heroMotion(
  itemId: () => string | undefined,
  backdropUrl: () => string | null,
  direction: () => -1 | 0 | 1,
) {
  const progress = createAnimatedValue(1);
  const outgoingBackdrop = signal<string | null>(null);
  const travel = signal<-1 | 0 | 1>(0);
  let previousId: string | undefined;
  let previousBackdrop: string | null = null;
  let revision = 0;

  effect(() => {
    const nextId = itemId();
    const nextBackdrop = backdropUrl();
    const dir = untracked(direction);
    const prevId = previousId;
    const prevBackdrop = previousBackdrop;
    previousId = nextId;
    previousBackdrop = nextBackdrop;

    if (!prevId || nextId === prevId || dir === 0 || reducedMotion()) {
      outgoingBackdrop.set(null);
      travel.set(0);
      progress.set(1);
      return;
    }

    const id = ++revision;
    travel.set(dir);
    outgoingBackdrop.set(prevBackdrop && prevBackdrop !== nextBackdrop ? prevBackdrop : null);
    progress.set(0);
    const animation = Animated.timing(progress, {
      toValue: 1,
      duration: duration.change,
      easing: Easing.out(Easing.cubic),
    });
    void animation.start(({ finished }) => {
      if (id === revision && finished) {
        outgoingBackdrop.set(null);
      }
    });
    return () => {
      revision++;
      animation.stop();
    };
  });

  const fgOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [0.25, 1] });
  const bgOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.78] });
  const outOpacity = progress.interpolate({ inputRange: [0, 1], outputRange: [0.78, 0] });
  const fgShiftRight = progress.interpolate({ inputRange: [0, 1], outputRange: [motionOffset.heroForeground, 0] });
  const fgShiftLeft = progress.interpolate({ inputRange: [0, 1], outputRange: [-motionOffset.heroForeground, 0] });
  const bgShiftRight = progress.interpolate({ inputRange: [0, 1], outputRange: [motionOffset.heroBackground, 0] });
  const bgShiftLeft = progress.interpolate({ inputRange: [0, 1], outputRange: [-motionOffset.heroBackground, 0] });

  return {
    outgoingBackdrop,
    foregroundStyle: () => {
      const dir = travel();
      return {
        opacity: fgOpacity,
        transform: dir === 0 ? [] : [{ translateX: dir > 0 ? fgShiftRight : fgShiftLeft }],
      };
    },
    backgroundStyle: () => {
      const dir = travel();
      return {
        opacity: bgOpacity,
        transform: dir === 0 ? [] : [{ translateX: dir > 0 ? bgShiftRight : bgShiftLeft }],
      };
    },
    outgoingBackgroundStyle: () => ({
      opacity: outOpacity,
      pointerEvents: "none" as const,
    }),
  };
}

export const heroBackdropMask =
  "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.92) 48%, rgba(0,0,0,0.42) 78%, rgba(0,0,0,0) 100%)";

export function heroDotStyle(active: boolean) {
  return {
    width: active ? 24 : 6,
    height: 4,
    borderRadius: 99,
    opacity: active ? 0.95 : 0.4,
    overflow: "hidden" as const,
    transitionProperty: "width, opacity",
    transitionDuration: reducedMotion() ? 0 : duration.accent,
    transitionTimingFunction: "ease-out",
  } as const;
}

export function heroDotTrackStyle(active: boolean) {
  return {
    width: active ? 24 : 6,
    height: 4,
    borderRadius: 99,
    overflow: "hidden" as const,
    transitionProperty: "width",
    transitionDuration: reducedMotion() ? 0 : duration.accent,
    transitionTimingFunction: "ease-out",
  } as const;
}

export function heroDotFillStyle(progress: number) {
  if (reducedMotion()) {
    return {
      height: 4,
      width: "100%" as `${number}%`,
      borderRadius: 99,
      transitionProperty: "width",
      transitionDuration: 0,
      transitionTimingFunction: "linear",
    } as const;
  }
  const clamped = Math.max(0, Math.min(1, progress));
  return {
    height: 4,
    width: `${Math.round(clamped * 100)}%` as `${number}%`,
    borderRadius: 99,
    transitionProperty: "width",
    transitionDuration: clamped <= 0.01 ? 0 : 120,
    transitionTimingFunction: "linear",
  } as const;
}

export function posterInnerStyle(hovered: boolean, pressed: boolean) {
  if (reducedMotion()) {
    return {
      transitionProperty: "opacity" as const,
      transitionDuration: 0,
    };
  }
  const scale = pressed
    ? motionOffset.posterPressScale
    : hovered
      ? motionOffset.posterHoverScale
      : 1;
  const translateY = !pressed && hovered ? motionOffset.posterHoverY : 0;
  return {
    transform: [{ translateY }, { scale }],
    transitionProperty: "transform" as const,
    transitionDuration: pressed ? 0 : duration.fast,
    transitionTimingFunction: "ease-out" as const,
  };
}

export function favoriteAccentMotion(itemId: () => string | undefined) {
  const scale = createAnimatedValue(1);
  const ringOpacity = createAnimatedValue(0);
  const ringScale = createAnimatedValue(0.9);
  let bounceRevision = 0;
  let sparkleRevision = 0;
  let activeBounce: ReturnType<typeof Animated.sequence> | undefined;
  let activeSparkle: ReturnType<typeof Animated.parallel> | undefined;

  function reset() {
    bounceRevision++;
    sparkleRevision++;
    activeBounce?.stop();
    activeSparkle?.stop();
    activeBounce = undefined;
    activeSparkle = undefined;
    scale.set(1);
    ringOpacity.set(0);
    ringScale.set(0.9);
  }

  effect(() => {
    itemId();
    reset();
    return reset;
  });

  function bounce() {
    if (reducedMotion()) {
      scale.set(1);
      return;
    }
    const id = ++bounceRevision;
    activeBounce?.stop();
    const anim = Animated.sequence([
      Animated.timing(scale, {
        toValue: 0.92,
        duration: 70,
        easing: Easing.out(Easing.quad),
      }),
      Animated.timing(scale, {
        toValue: 1.08,
        duration: 110,
        easing: Easing.out(Easing.cubic),
      }),
      Animated.timing(scale, {
        toValue: 1,
        duration: 120,
        easing: Easing.inOut(Easing.quad),
      }),
    ]);
    activeBounce = anim;
    void anim.start(() => {
      if (id === bounceRevision) activeBounce = undefined;
    });
  }

  function sparkle() {
    if (reducedMotion()) {
      ringOpacity.set(0);
      return;
    }
    const id = ++sparkleRevision;
    activeSparkle?.stop();
    ringOpacity.set(0);
    ringScale.set(0.9);
    const anim = Animated.parallel([
      Animated.sequence([
        Animated.timing(ringOpacity, {
          toValue: 0.85,
          duration: 100,
          easing: Easing.out(Easing.cubic),
        }),
        Animated.timing(ringOpacity, {
          toValue: 0,
          duration: 200,
          easing: Easing.in(Easing.quad),
        }),
      ]),
      Animated.timing(ringScale, {
        toValue: 1.22,
        duration: duration.accent,
        easing: Easing.out(Easing.cubic),
      }),
    ]);
    activeSparkle = anim;
    void anim.start(() => {
      if (id === sparkleRevision) {
        activeSparkle = undefined;
        ringOpacity.set(0);
      }
    });
  }

  return {
    bounce,
    sparkle,
    buttonStyle: { transform: [{ scale }] },
    sparkleStyle: {
      position: "absolute" as const,
      top: -2,
      left: -2,
      right: -2,
      bottom: -2,
      borderRadius: 8,
      borderWidth: 1.5,
      borderColor: "var(--ring)",
      pointerEvents: "none" as const,
      opacity: ringOpacity,
      transform: [{ scale: ringScale }],
    },
  };
}

export function dialogPanelMotion(open: () => boolean) {
  const progress = createAnimatedValue(untracked(open) ? 1 : 0);
  effect(() => {
    const isOpen = open();
    if (reducedMotion()) {
      progress.set(isOpen ? 1 : 0);
      return;
    }
    const animation = Animated.timing(progress, {
      toValue: isOpen ? 1 : 0,
      duration: isOpen ? duration.enter : duration.exit,
      easing: isOpen ? Easing.out(Easing.cubic) : Easing.in(Easing.quad),
    });
    void animation.start();
    return () => {
      animation.stop();
    };
  });
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [0.98, 1] });
  const translateY = progress.interpolate({ inputRange: [0, 1], outputRange: [-6, 0] });
  return {
    style: () => ({
      transform: [{ translateY }, { scale }],
      pointerEvents: open() ? ("auto" as const) : ("none" as const),
    }),
  };
}

export function transientFeedbackMotion() {
  const mounted = signal(false);
  const label = signal("");
  const opacity = createAnimatedValue(0);
  const scale = createAnimatedValue(0.92);
  let revision = 0;
  let running: ReturnType<typeof Animated.parallel> | undefined;

  function clear() {
    revision++;
    running?.stop();
    running = undefined;
    opacity.set(0);
    scale.set(0.92);
    mounted.set(false);
  }

  effect(() => {
    if (reducedMotion()) clear();
    return clear;
  });

  function pulse(text: string) {
    if (reducedMotion()) return;
    const id = ++revision;
    running?.stop();
    label.set(text);
    mounted.set(true);
    opacity.set(0);
    scale.set(0.92);
    const anim = Animated.parallel([
      Animated.sequence([
        Animated.timing(opacity, {
          toValue: 0.92,
          duration: duration.fast,
          easing: Easing.out(Easing.cubic),
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: duration.pauseFeedback - duration.fast,
          easing: Easing.in(Easing.quad),
        }),
      ]),
      Animated.timing(scale, {
        toValue: 1.04,
        duration: duration.pauseFeedback,
        easing: Easing.out(Easing.cubic),
      }),
    ]);
    running = anim;
    void anim.start(({ finished }) => {
      if (id === revision && finished) {
        running = undefined;
        mounted.set(false);
      }
    });
  }

  return {
    mounted,
    label,
    pulse,
    clear,
    style: {
      pointerEvents: "none" as const,
      paddingLeft: 18,
      paddingRight: 18,
      paddingTop: 10,
      paddingBottom: 10,
      borderRadius: 99,
      backgroundColor: "rgba(12, 12, 15, 0.78)",
      borderWidth: 1,
      borderColor: "rgba(255, 255, 255, 0.16)",
      opacity,
      transform: [{ scale }],
    },
    textStyle: {
      color: "#fafafa",
      fontSize: 13,
      fontWeight: "600" as const,
    },
  };
}

export function scrubTrackStyle(scrubbing: boolean) {
  if (reducedMotion()) return {};
  return {
    transform: [{ scaleY: scrubbing ? 1.4 : 1 }],
    transitionProperty: "transform" as const,
    transitionDuration: duration.fast,
    transitionTimingFunction: "ease-out" as const,
  };
}
