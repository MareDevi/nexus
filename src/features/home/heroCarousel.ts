import { signal } from "nsh";

export const HERO_CAROUSEL_INTERVAL_MS = 8000;
export const HERO_CAROUSEL_TICK_MS = 100;

export interface HeroCarouselOptions {
  intervalMs?: number;
  onAdvance: () => void;
}

export interface HeroCarouselController {
  progress: () => number;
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
  let elapsedMs = 0;
  let itemCount = 0;
  let hovered = false;
  let scrolledAway = false;
  let focused = true;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const isPaused = () => disposed || itemCount <= 1 || hovered || scrolledAway || !focused;

  function reset() {
    elapsedMs = 0;
    progress.set(0);
  }

  function tick(deltaMs: number) {
    if (deltaMs <= 0 || isPaused()) return;
    elapsedMs += deltaMs;
    if (elapsedMs >= intervalMs) {
      elapsedMs = 0;
      progress.set(0);
      options.onAdvance();
      return;
    }
    progress.set(Math.min(1, elapsedMs / intervalMs));
  }

  function dispose() {
    disposed = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function start(tickMs = HERO_CAROUSEL_TICK_MS) {
    if (disposed) return dispose;
    if (timer !== null) clearInterval(timer);
    timer = setInterval(() => tick(tickMs), tickMs);
    return dispose;
  }

  return {
    progress,
    isPaused,
    setItemCount: (count: number) => {
      itemCount = Math.max(0, count);
      if (itemCount <= 1) reset();
    },
    setHovered: (next: boolean) => {
      hovered = next;
    },
    setScrolledAway: (next: boolean) => {
      scrolledAway = next;
    },
    setFocused: (next: boolean) => {
      focused = next;
    },
    reset,
    tick,
    start,
    dispose,
  };
}
