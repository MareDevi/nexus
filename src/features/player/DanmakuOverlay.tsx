import { nativeComponent } from "nsh";
import type { DanmakuPreferences } from "./danmaku/store";

export interface DanmakuOverlayProps {
  config?: DanmakuPreferences;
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
