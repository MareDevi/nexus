import { MpvInfo } from "nexus-mpv";
import { nativeComponent } from "nsh";
import type { DanmakuPreferences } from "./danmaku/store";

export interface DanmakuOverlayProps {
  config?: DanmakuPreferences;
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
export const DanmakuOverlay = nativeComponent<DanmakuOverlayProps>(
  "nexus/danmaku-overlay",
  {
    props: ["config"],
  },
);
