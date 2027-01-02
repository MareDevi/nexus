import {
  Animated,
  computed,
  createAnimatedValue,
  createMotion,
  Easing,
  effect,
  reduceMotion,
  signal,
  untracked,
  type AnimatedNode,
  type AnimatedValue,
  type LayoutAnimationAnimation,
} from "nsh";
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
  shake: 280,
  heartbeat: 360,
} as const;

export const springs = {
  spatial: {
    snappy: { stiffness: 420, damping: 32, mass: 1 },
    standard: { stiffness: 280, damping: 28, mass: 1 },
    returnFast: { stiffness: 340, damping: 30, mass: 1 },
    gentle: { stiffness: 180, damping: 24, mass: 1 },
    expressive: { stiffness: 360, damping: 22, mass: 1 },
  },
  effects: {
    fast: { stiffness: 480, damping: 44, mass: 1 },
    standard: { stiffness: 300, damping: 35, mass: 1 },
  },
} as const;

export const frameRates = {
  ambient: 30,
} as const;

export const motionOffset = {
  edge: 10,
  reveal: 8,
  dialogY: -8,
  dialogScale: 0.96,
  heroForeground: 12,
  heroBackground: 6,
  navHeight: 80,
  navFadeDistance: 120,
  posterHoverY: -3,
  posterHoverScale: 1.025,
  posterPressScale: 0.98,
  scrubHoverScaleY: 1.5,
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

export function lyricLineTransition() {
  return {
    transitionProperty: "colors, opacity, transform",
    transitionDuration: reducedMotion() ? 0 : duration.heartbeat,
    transitionTimingFunction: "ease-out",
  } as const;
}

export function animateLocalLayout(
  node: { animateLayout?: (transition?: LayoutAnimationAnimation) => void } | null | undefined,
  spring: { stiffness: number; damping: number; mass: number } = springs.spatial.gentle,
) {
  if (reducedMotion() || !node?.animateLayout) return;
  node.animateLayout({
    type: "spring",
    stiffness: spring.stiffness,
    damping: spring.damping,
    mass: spring.mass,
  });
}

export function scrollNavMotion(scrollY: AnimatedValue, navHeight: number = motionOffset.navHeight) {
  const navBgOpacity = scrollY.interpolate({
    inputRange: [0, motionOffset.navFadeDistance],
    outputRange: [0, 0.92],
    extrapolate: "clamp",
  });
  const navHidden = scrollY.diffClamp(0, navHeight, { snap: true });
  const navTranslateY = navHidden.mul(-1);
  return {
    navBgOpacity,
    navTranslateY,
  };
}

export function scrollHeroMotion(
  scrollY: AnimatedValue,
  heroHeight: () => number,
  navHeight: number = motionOffset.navHeight,
) {
  const { navBgOpacity, navTranslateY } = scrollNavMotion(scrollY, navHeight);
  const h = Math.max(240, untracked(heroHeight));
  const backdropTranslateY = scrollY.interpolate({
    inputRange: [0, h],
    outputRange: [0, h * 0.35],
    extrapolate: "clamp",
  });
  const backdropScale = scrollY.interpolate({
    inputRange: [-120, 0, h],
    outputRange: [1.08, 1, 1.04],
    extrapolate: "clamp",
  });
  const backdropOpacity = scrollY.interpolate({
    inputRange: [0, h * 0.85],
    outputRange: [1, 0.15],
    extrapolate: "clamp",
  });
  return {
    navBgOpacity,
    navTranslateY,
    backdropTranslateY,
    backdropScale,
    backdropOpacity,
  };
}

export function navMotionStyle(
  navTranslateY?: AnimatedNode,
  navBgOpacity?: AnimatedNode,
) {
  if (reducedMotion()) {
    return {
      transform: [] as { translateY: AnimatedNode }[],
      bgOpacity: undefined as AnimatedNode | undefined,
    };
  }
  return {
    transform: navTranslateY ? [{ translateY: navTranslateY }] : [],
    bgOpacity: navBgOpacity,
  };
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
    const animation = Animated.spring(opacity, {
      toValue: 1,
      ...(entering ? springs.effects.standard : springs.effects.fast),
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
  const offsets = Array.from({ length: groups }, () =>
    createAnimatedValue(shouldAnimate ? motionOffset.reveal : 0),
  );
  let ran = !shouldAnimate;
  effect(() => {
    if (reducedMotion() || ran) {
      ran = true;
      for (const value of opacities) value.set(1);
      for (const value of offsets) value.set(0);
      return;
    }
    ran = true;
    const animations = opacities.map((opacityValue, index) =>
      Animated.parallel([
        Animated.spring(opacityValue, {
          toValue: 1,
          ...springs.effects.standard,
        }),
        Animated.spring(offsets[index]!, {
          toValue: 0,
          ...springs.spatial.gentle,
        }),
      ]),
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
        transform: [{ translateY: offsets[i]! }],
      };
    },
  };
}

export const cardFeedback = {
  hover: { opacity: 0.92 },
  pressed: { opacity: 0.76, transitionDuration: 0 },
  focus: { outlineWidth: 2, outlineOffset: 2, outlineColor: "var(--ring)" },
} as const;

export const posterCardFeedback = {
  hover: {
    opacity: 0.92,
    transform: [{ translateY: motionOffset.posterHoverY }, { scale: motionOffset.posterHoverScale }],
  },
  pressed: {
    opacity: 0.76,
    transform: [{ scale: motionOffset.posterPressScale }],
    transitionDuration: 0,
  },
  focus: cardFeedback.focus,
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
  const offset = createAnimatedValue(motionOffset.edge);
  const upward = offset.mul(-1);
  effect(() => {
    const open = shown();
    if (reducedMotion()) {
      opacity.set(open ? 1 : 0);
      offset.set(open ? 0 : motionOffset.edge);
      mounted.set(open);
      return;
    }
    if (!open && !untracked(mounted)) return;
    if (open) mounted.set(true);
    const animation = Animated.parallel([
      Animated.spring(opacity, {
        toValue: open ? 1 : 0,
        ...springs.effects.fast,
      }),
      Animated.spring(offset, {
        toValue: open ? 0 : motionOffset.edge,
        ...springs.spatial.standard,
      }),
    ]);
    let current = true;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const finishClose = () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (current && !open && !shown()) {
        animation.stop();
        opacity.set(0);
        offset.set(motionOffset.edge);
        mounted.set(false);
      }
    };
    if (!open) {
      fallbackTimer = setTimeout(finishClose, 600);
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
    const animation = Animated.spring(progress, {
      toValue: 1,
      ...springs.spatial.gentle,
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

  const fgOpacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0.25, 1],
    extrapolate: "clamp",
  });
  const bgOpacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 0.78],
    extrapolate: "clamp",
  });
  const outOpacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0.78, 0],
    extrapolate: "clamp",
  });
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

export const detailHeroBackdropStyle = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  opacity: 0.56,
  maskImage:
    "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.88) 45%, rgba(0,0,0,0.35) 78%, rgba(0,0,0,0) 100%)",
} as const;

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

export function heroDotFillAnimatedStyle(progressAnim: AnimatedValue) {
  if (reducedMotion()) {
    return {
      height: 4,
      width: 24,
      borderRadius: 99,
    } as const;
  }
  return {
    height: 4,
    width: 24,
    borderRadius: 99,
    transform: [
      {
        translateX: progressAnim.interpolate({
          inputRange: [0, 1],
          outputRange: [-24, 0],
          extrapolate: "clamp",
        }),
      },
    ],
  };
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

export function posterHoverMotion(hovered: () => boolean, pressed: () => boolean) {
  const scale = createAnimatedValue(1);
  const translateY = createAnimatedValue(0);
  let initialized = false;

  effect(() => {
    const isPressed = pressed();
    const isHovered = hovered();
    const targetScale = isPressed
      ? motionOffset.posterPressScale
      : isHovered
        ? motionOffset.posterHoverScale
        : 1;
    const targetY = !isPressed && isHovered ? motionOffset.posterHoverY : 0;

    if (!initialized) {
      initialized = true;
      if (targetScale === 1 && targetY === 0) return;
    }

    if (reducedMotion()) {
      scale.set(1);
      translateY.set(0);
      return;
    }

    const anim = Animated.parallel([
      Animated.spring(scale, {
        toValue: targetScale,
        ...springs.spatial.snappy,
      }),
      Animated.spring(translateY, {
        toValue: targetY,
        ...springs.spatial.snappy,
      }),
    ]);
    void anim.start();
    return () => {
      anim.stop();
    };
  });

  return {
    style: {
      transform: [{ translateY }, { scale }],
    },
  };
}

export function favoriteAccentMotion(itemId: () => string | undefined) {
  const buttonMotion = createMotion();
  const ringOpacity = createAnimatedValue(0);
  const ringScale = createAnimatedValue(0.9);
  let sparkleRevision = 0;
  let activeSparkle: ReturnType<typeof Animated.parallel> | undefined;

  function reset() {
    sparkleRevision++;
    buttonMotion.reset();
    activeSparkle?.stop();
    activeSparkle = undefined;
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
      buttonMotion.reset();
      return;
    }
    buttonMotion.scale.set(0.9);
    void buttonMotion.play(
      { keyframes: { scale: [0.9, 1] } },
      { spring: springs.spatial.expressive },
    );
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
    void buttonMotion.play("heartbeat", { duration: duration.heartbeat });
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
      Animated.spring(ringScale, {
        toValue: 1.24,
        ...springs.spatial.standard,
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
    buttonStyle: buttonMotion.style,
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

export function shakeMotion() {
  const motion = createMotion();

  function trigger() {
    if (reducedMotion()) {
      motion.reset();
      return;
    }
    void motion.play("shake", { duration: duration.shake });
  }

  return {
    trigger,
    reset: () => motion.reset(),
    style: motion.style,
  };
}

export function dialogPanelMotion(open: () => boolean) {
  const motion = createMotion({
    initial: untracked(open)
      ? { scale: 1, translateY: 0 }
      : { scale: motionOffset.dialogScale, translateY: motionOffset.dialogY },
  });

  effect(() => {
    const isOpen = open();
    if (reducedMotion()) {
      motion.stop();
      motion.scale.set(1);
      motion.translateY.set(0);
      return;
    }
    const anim = Animated.parallel([
      Animated.spring(motion.scale, {
        toValue: isOpen ? 1 : motionOffset.dialogScale,
        ...springs.spatial.standard,
      }),
      Animated.spring(motion.translateY, {
        toValue: isOpen ? 0 : motionOffset.dialogY,
        ...springs.spatial.standard,
      }),
    ]);
    void anim.start();
    return () => {
      anim.stop();
    };
  });

  return {
    style: () => ({
      transform: motion.transform,
      pointerEvents: open() ? ("auto" as const) : ("none" as const),
    }),
  };
}

export function musicViewTransition(key?: () => unknown, initialOffset = 14) {
  const opacity = createAnimatedValue(untracked(reducedMotion) ? 1 : 0);
  const translateY = createAnimatedValue(untracked(reducedMotion) ? 0 : initialOffset);
  let previous: unknown;
  let initial = true;

  effect(() => {
    const next = key?.();
    const changed = initial || next !== previous;
    initial = false;
    previous = next;
    if (reducedMotion() || !changed) {
      opacity.set(1);
      translateY.set(0);
      return;
    }
    opacity.set(0);
    translateY.set(initialOffset);
    const anim = Animated.parallel([
      Animated.spring(opacity, {
        toValue: 1,
        ...springs.effects.standard,
      }),
      Animated.spring(translateY, {
        toValue: 0,
        ...springs.spatial.standard,
      }),
    ]);
    void anim.start();
    return () => {
      anim.stop();
    };
  });

  return {
    opacity,
    transform: [{ translateY }],
  };
}

export function musicSheetMotion(open: () => boolean, enterOffset = 42, exitOffset = 28) {
  const mounted = signal(untracked(open));
  const opacity = createAnimatedValue(untracked(open) ? 1 : 0);
  const translateY = createAnimatedValue(untracked(open) || untracked(reducedMotion) ? 0 : enterOffset);
  const scale = createAnimatedValue(untracked(open) || untracked(reducedMotion) ? 1 : 0.985);
  let revision = 0;

  effect(() => {
    const isOpen = open();
    const rev = ++revision;
    if (reducedMotion()) {
      mounted.set(isOpen);
      opacity.set(isOpen ? 1 : 0);
      translateY.set(0);
      scale.set(1);
      return;
    }
    if (isOpen) {
      mounted.set(true);
      opacity.set(0);
      translateY.set(enterOffset);
      scale.set(0.985);
      const anim = Animated.parallel([
        Animated.spring(opacity, { toValue: 1, ...springs.effects.standard }),
        Animated.spring(translateY, { toValue: 0, ...springs.spatial.standard }),
        Animated.spring(scale, { toValue: 1, ...springs.spatial.standard }),
      ]);
      void anim.start();
      return () => {
        anim.stop();
      };
    }
    if (!untracked(mounted)) return;
    const anim = Animated.parallel([
      Animated.spring(opacity, { toValue: 0, ...springs.effects.fast }),
      Animated.spring(translateY, { toValue: exitOffset, ...springs.spatial.returnFast }),
      Animated.spring(scale, { toValue: 0.985, ...springs.spatial.returnFast }),
    ]);
    void anim.start(({ finished }) => {
      if (finished && rev === revision && !untracked(open)) {
        mounted.set(false);
      }
    });
    return () => {
      anim.stop();
    };
  });

  return {
    mounted,
    style: () => ({
      opacity,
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
        Animated.spring(opacity, {
          toValue: 0.94,
          ...springs.effects.fast,
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: duration.pauseFeedback - duration.fast,
          easing: Easing.in(Easing.quad),
        }),
      ]),
      Animated.spring(scale, {
        toValue: 1.04,
        ...springs.spatial.snappy,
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
    transform: [{ scaleY: scrubbing ? motionOffset.scrubHoverScaleY : 1 }],
    transitionProperty: "transform" as const,
    transitionDuration: duration.fast,
    transitionTimingFunction: "ease-out" as const,
  };
}

export function scrubTrackMotion(scrubbing: () => boolean) {
  const scaleY = createAnimatedValue(1);

  effect(() => {
    const active = scrubbing();
    if (reducedMotion()) {
      scaleY.set(1);
      return;
    }
    const anim = Animated.spring(scaleY, {
      toValue: active ? motionOffset.scrubHoverScaleY : 1,
      ...springs.spatial.snappy,
    });
    void anim.start();
    return () => {
      anim.stop();
    };
  });

  return {
    style: {
      transform: [{ scaleY }],
    },
  };
}
