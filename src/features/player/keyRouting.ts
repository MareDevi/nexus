import {
  formatMpvKeyName,
  resolvePlayerShortcut,
  type PlayerShortcutAction,
} from "./store";

export interface PlayerKeyEventLike {
  key: string;
  modifiers?: {
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
    platform?: boolean;
  };
}

export interface PlayerKeyRouteContext {
  activePopover: string | null;
  scrubbing: boolean;
  hasNextCountdown: boolean;
}

export type PlayerKeyRouteResult =
  | { kind: "pass-to-popover" }
  | { kind: "close-popover" }
  | { kind: "cancel-scrub" }
  | { kind: "player-shortcut"; action: PlayerShortcutAction }
  | { kind: "mpv-or-shader-key"; mpvKey: string }
  | { kind: "ignore" };

export function routePlayerKeyEvent(
  event: PlayerKeyEventLike,
  context: PlayerKeyRouteContext,
): PlayerKeyRouteResult {
  const mods = event.modifiers;
  const hasModifier = Boolean(mods?.control || mods?.alt || mods?.platform);

  if (context.activePopover !== null) {
    if (event.key === "Escape" && !hasModifier) {
      return { kind: "close-popover" };
    }
    return { kind: "pass-to-popover" };
  }

  if (context.scrubbing && event.key === "Escape" && !hasModifier) {
    return { kind: "cancel-scrub" };
  }

  const action = hasModifier ? null : resolvePlayerShortcut(event.key);
  if (action) {
    if (action.type === "skipActiveSegment" && context.hasNextCountdown) {
      return { kind: "ignore" };
    }
    return { kind: "player-shortcut", action };
  }

  const mpvKey = formatMpvKeyName(event);
  if (mpvKey) {
    return { kind: "mpv-or-shader-key", mpvKey };
  }

  return { kind: "ignore" };
}
