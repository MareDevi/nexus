import { signal } from "nsh";

export type HwdecMode = "auto-safe" | "vaapi" | "nvdec" | "no";

export const HWDEC_OPTIONS: Array<{ value: HwdecMode; label: string }> = [
  { value: "auto-safe", label: "自动（推荐）" },
  { value: "vaapi", label: "VA-API" },
  { value: "nvdec", label: "NVDEC" },
  { value: "no", label: "关闭（软解）" },
];

export interface PlaybackPreferences {
  hwdec: HwdecMode;
  subFontsDir: string;
  mpvConfigDir: string;
  autoPlayNext: boolean;
  skipIntroEnabled: boolean;
  autoSkipIntro: boolean;
  autoPlayCountdownSeconds: number;
}

export const playbackHwdec = signal<HwdecMode>("auto-safe");
export const playbackSubFontsDir = signal<string>("");
export const playbackMpvConfigDir = signal<string>("");
export const playbackAutoPlayNext = signal<boolean>(true);
export const playbackSkipIntroEnabled = signal<boolean>(true);
export const playbackAutoSkipIntro = signal<boolean>(false);
export const playbackCountdownSeconds = signal<number>(10);

export function snapshotPlaybackPreferences(): PlaybackPreferences {
  return {
    hwdec: playbackHwdec(),
    subFontsDir: playbackSubFontsDir(),
    mpvConfigDir: playbackMpvConfigDir(),
    autoPlayNext: playbackAutoPlayNext(),
    skipIntroEnabled: playbackSkipIntroEnabled(),
    autoSkipIntro: playbackAutoSkipIntro(),
    autoPlayCountdownSeconds: playbackCountdownSeconds(),
  };
}

export function hydratePlaybackPreferences(prefs?: Partial<PlaybackPreferences> | null): void {
  if (!prefs) {
    playbackHwdec.set("auto-safe");
    playbackSubFontsDir.set("");
    playbackMpvConfigDir.set("");
    playbackAutoPlayNext.set(true);
    playbackSkipIntroEnabled.set(true);
    playbackAutoSkipIntro.set(false);
    playbackCountdownSeconds.set(10);
    return;
  }
  if (
    prefs.hwdec === "auto-safe" ||
    prefs.hwdec === "vaapi" ||
    prefs.hwdec === "nvdec" ||
    prefs.hwdec === "no"
  ) {
    playbackHwdec.set(prefs.hwdec);
  }
  if (typeof prefs.subFontsDir === "string") {
    playbackSubFontsDir.set(prefs.subFontsDir);
  }
  if (typeof prefs.mpvConfigDir === "string") {
    playbackMpvConfigDir.set(prefs.mpvConfigDir);
  }
  if (typeof prefs.autoPlayNext === "boolean") {
    playbackAutoPlayNext.set(prefs.autoPlayNext);
  }
  if (typeof prefs.skipIntroEnabled === "boolean") {
    playbackSkipIntroEnabled.set(prefs.skipIntroEnabled);
  }
  if (typeof prefs.autoSkipIntro === "boolean") {
    playbackAutoSkipIntro.set(prefs.autoSkipIntro);
  }
  if (typeof prefs.autoPlayCountdownSeconds === "number") {
    playbackCountdownSeconds.set(Math.max(3, Math.min(30, Math.round(prefs.autoPlayCountdownSeconds))));
  }
}
