import { Animated, createAnimatedValue, Easing, signal, type AnimatedValue } from "nsh";

export const HERO_CAROUSEL_INTERVAL_MS = 8000;
export const HERO_CAROUSEL_TICK_MS = 100;

export interface HeroCarouselOptions {
  intervalMs?: number;
  onAdvance: () => void;
}

export interface HeroCarouselController {
  progress: () => number;
  progressAnim: AnimatedValue;
  isPaused: () => boolean;
  setItemCount: (count: number) => void;
  setHovered: (hovered: boolean) => void;
  setScrolledAway: (scrolledAway: boolean) => void;
  setFocused: (focused: boolean) => void;
  reset: () => void;
  tick: (deltaMs: number) => void;
  start: (tickMs?: number) => () => void;
  dispose: () => void;
}

export function createHeroCarouselController(
  options: HeroCarouselOptions,
): HeroCarouselController {
  const intervalMs = Math.max(1000, options.intervalMs ?? HERO_CAROUSEL_INTERVAL_MS);
  const progress = signal(0);
  const progressAnim = createAnimatedValue(0);
  let elapsedMs = 0;
  let itemCount = 0;
  let hovered = false;
  let scrolledAway = false;
  let focused = true;
  let started = false;
  let disposed = false;
  let runRevision = 0;
  let segmentStartedAt: number | null = null;
  let activeAnimation: ReturnType<typeof Animated.timing> | null = null;

  const isPaused = () => disposed || itemCount <= 1 || hovered || scrolledAway || !focused;

  function stopNativeAnimation(recordElapsed: boolean) {
    runRevision += 1;
    if (recordElapsed && segmentStartedAt !== null) {
      elapsedMs = Math.min(intervalMs, elapsedMs + Math.max(0, Date.now() - segmentStartedAt));
    }
    segmentStartedAt = null;
    if (activeAnimation) {
      activeAnimation.stop();
      activeAnimation = null;
    }
  }

  function syncNativeAnimation() {
    if (!started) return;
    if (isPaused()) {
      stopNativeAnimation(true);
      progressAnim.set(Math.min(1, elapsedMs / intervalMs));
      return;
    }
    if (activeAnimation) return;
    const remainingMs = Math.max(16, intervalMs - elapsedMs);
    const id = ++runRevision;
    segmentStartedAt = Date.now();
    progressAnim.set(Math.min(1, elapsedMs / intervalMs));
    const anim = Animated.timing(progressAnim, {
      toValue: 1,
      duration: remainingMs,
      easing: Easing.linear,
    });
    activeAnimation = anim;
    void anim.start(({ finished }) => {
      if (id !== runRevision || !finished || isPaused()) return;
      activeAnimation = null;
      segmentStartedAt = null;
      elapsedMs = 0;
      progress.set(0);
      progressAnim.set(0);
      options.onAdvance();
      syncNativeAnimation();
    });
  }

  function reset() {
    stopNativeAnimation(false);
    elapsedMs = 0;
    progress.set(0);
    progressAnim.set(0);
    syncNativeAnimation();
  }

  function tick(deltaMs: number) {
    if (deltaMs <= 0 || isPaused()) return;
    elapsedMs += deltaMs;
    if (elapsedMs >= intervalMs) {
      elapsedMs = 0;
      progress.set(0);
      progressAnim.set(0);
      options.onAdvance();
      return;
    }
    const next = Math.min(1, elapsedMs / intervalMs);
    progress.set(next);
    progressAnim.set(next);
  }

  function dispose() {
    disposed = true;
    started = false;
    stopNativeAnimation(false);
  }

  function start(_tickMs = HERO_CAROUSEL_TICK_MS) {
    if (disposed) return dispose;
    started = true;
    syncNativeAnimation();
    return dispose;
  }

  return {
    progress,
    progressAnim,
    isPaused,
    setItemCount: (count: number) => {
      itemCount = Math.max(0, count);
      if (itemCount <= 1) {
        reset();
      } else {
        syncNativeAnimation();
      }
    },
    setHovered: (next: boolean) => {
      if (hovered === next) return;
      hovered = next;
      syncNativeAnimation();
    },
    setScrolledAway: (next: boolean) => {
      if (scrolledAway === next) return;
      scrolledAway = next;
      syncNativeAnimation();
    },
    setFocused: (next: boolean) => {
      if (focused === next) return;
      focused = next;
      syncNativeAnimation();
    },
    reset,
    tick,
    start,
    dispose,
  };
}
