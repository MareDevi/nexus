import { MpvInfo } from "nexus-mpv";
import { nativeComponent } from "nsh";
import type { DanmakuPreferences } from "./danmaku/store";

export interface DanmakuOverlayConfig extends DanmakuPreferences {
  offsetSec?: number;
}

export interface DanmakuOverlayErrorEvent {
  code: string;
  detail?: string;
}

export interface DanmakuOverlayProps {
  config?: DanmakuOverlayConfig;
  scaleFactor?: number;
}

export interface DanmakuOverlayEvents {
  error: DanmakuOverlayErrorEvent;
}

export function isDanmakuSupported(): boolean {
  try {
    return Boolean(MpvInfo.isDanmakuSupported());
  } catch {
    return false;
  }
}

/**
 * Transparent, pointer-transparent GPU-composited danmaku overlay.
 * Registered by `ext/nexus-mpv` under `"nexus/danmaku-overlay"`.
 */
export const DanmakuOverlay = nativeComponent<DanmakuOverlayProps, DanmakuOverlayEvents>(
  "nexus/danmaku-overlay",
  {
    props: ["config", "scaleFactor"],
    events: ["error"],
  },
);
