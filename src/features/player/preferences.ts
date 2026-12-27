import { signal } from "nsh";
import { ConfigStore } from "nexus-native";
import {
  defaultShaderPreferences,
  sanitizeShaderPreferences,
  type ShaderPreferences,
} from "./shaders";

export type HwdecMode = "auto-safe" | "vaapi" | "nvdec" | "no";

export const HWDEC_OPTIONS: Array<{
  value: HwdecMode;
  labelKey: "player.hwdecAuto" | "player.hwdecVaapi" | "player.hwdecNvdec" | "player.hwdecNo";
}> = [
  { value: "auto-safe", labelKey: "player.hwdecAuto" },
  { value: "vaapi", labelKey: "player.hwdecVaapi" },
  { value: "nvdec", labelKey: "player.hwdecNvdec" },
  { value: "no", labelKey: "player.hwdecNo" },
];

export interface PlaybackPreferences {
  hwdec: HwdecMode;
  subFontsDir: string;
  mpvConfigDir: string;
  shaders?: ShaderPreferences;
  autoPlayNext: boolean;
  skipIntroEnabled: boolean;
  autoSkipIntro: boolean;
  autoPlayCountdownSeconds: number;
  autoPlayNoticeSeconds?: number;
}

export const playbackHwdec = signal<HwdecMode>("auto-safe");
export const playbackSubFontsDir = signal<string>("");
export const playbackMpvConfigDir = signal<string>("");
export const playbackShaders = signal<ShaderPreferences>(defaultShaderPreferences());
export const shaderShortcutRecording = signal<boolean>(false);

/**
 * Mirrors Rust's `custom_conf.filter(|paths| paths.dir.is_dir())` check so JS UI
 * and native libmpv agree on whether external MPV config mode is active.
 */
export function isExternalMpvConfigActive(dir: string = playbackMpvConfigDir()): boolean {
  const trimmed = dir.trim();
  return Boolean(trimmed) && ConfigStore.isDirectory(trimmed);
}
export const playbackAutoPlayNext = signal<boolean>(true);
export const playbackSkipIntroEnabled = signal<boolean>(true);
export const playbackAutoSkipIntro = signal<boolean>(false);
export const playbackNoticeSeconds = signal<number>(15);
export const playbackCountdownSeconds = signal<number>(10);

export function snapshotPlaybackPreferences(): PlaybackPreferences {
  const shaders = playbackShaders();
  const isDefaultShaders =
    shaders.activePresetId === "off" &&
    Object.keys(shaders.builtinShortcuts).length === 0 &&
    shaders.customPresets.length === 0;
  return {
    hwdec: playbackHwdec(),
    subFontsDir: playbackSubFontsDir(),
    mpvConfigDir: playbackMpvConfigDir(),
    ...(isDefaultShaders ? {} : { shaders }),
    autoPlayNext: playbackAutoPlayNext(),
    skipIntroEnabled: playbackSkipIntroEnabled(),
    autoSkipIntro: playbackAutoSkipIntro(),
    ...(playbackNoticeSeconds() === 15 ? {} : { autoPlayNoticeSeconds: playbackNoticeSeconds() }),
    autoPlayCountdownSeconds: playbackCountdownSeconds(),
  };
}

export function hydratePlaybackPreferences(prefs?: Partial<PlaybackPreferences> | null): void {
  const notice = prefs?.autoPlayNoticeSeconds ?? 15;
  const countdown = prefs?.autoPlayCountdownSeconds ?? 10;
  playbackNoticeSeconds.set(Number.isFinite(notice) ? Math.max(5, Math.min(180, Math.round(notice))) : 15);
  playbackCountdownSeconds.set(Number.isFinite(countdown) ? Math.max(3, Math.min(30, Math.round(countdown))) : 10);
  if (!prefs) {
    playbackHwdec.set("auto-safe");
    playbackSubFontsDir.set("");
    playbackMpvConfigDir.set("");
    playbackShaders.set(defaultShaderPreferences());
    playbackAutoPlayNext.set(true);
    playbackSkipIntroEnabled.set(true);
    playbackAutoSkipIntro.set(false);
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
  playbackShaders.set(sanitizeShaderPreferences(prefs.shaders));
  if (typeof prefs.autoPlayNext === "boolean") {
    playbackAutoPlayNext.set(prefs.autoPlayNext);
  }
  if (typeof prefs.skipIntroEnabled === "boolean") {
    playbackSkipIntroEnabled.set(prefs.skipIntroEnabled);
  }
  if (typeof prefs.autoSkipIntro === "boolean") {
    playbackAutoSkipIntro.set(prefs.autoSkipIntro);
  }
}
