import { signal } from "nsh";
import { ConfigStore, DeviceInfo } from "nexus-native";
import {
  defaultShaderPreferences,
  sanitizeShaderPreferences,
  type ShaderPreferences,
} from "./shaders";
import {
  isVersionSelectionMode,
  type VersionSelectionMode,
} from "../detail/versionDecision";

export type HwdecMode =
  | "auto-safe"
  | "vaapi"
  | "nvdec"
  | "videotoolbox"
  | "d3d11va"
  | "vulkan"
  | "no";

type HwdecLabelKey =
  | "player.hwdecAuto"
  | "player.hwdecVaapi"
  | "player.hwdecNvdec"
  | "player.hwdecVideotoolbox"
  | "player.hwdecD3d11va"
  | "player.hwdecVulkan"
  | "player.hwdecNo";

export interface HwdecOption {
  value: HwdecMode;
  labelKey: HwdecLabelKey;
}

export function hwdecOptionsForPlatform(platform: string = DeviceInfo.platform()): HwdecOption[] {
  if (platform === "macos") {
    return [
      { value: "auto-safe", labelKey: "player.hwdecAuto" },
      { value: "videotoolbox", labelKey: "player.hwdecVideotoolbox" },
      { value: "no", labelKey: "player.hwdecNo" },
    ];
  }
  if (platform === "windows") {
    return [
      { value: "auto-safe", labelKey: "player.hwdecAuto" },
      { value: "d3d11va", labelKey: "player.hwdecD3d11va" },
      { value: "nvdec", labelKey: "player.hwdecNvdec" },
      { value: "no", labelKey: "player.hwdecNo" },
    ];
  }
  return [
    { value: "auto-safe", labelKey: "player.hwdecAuto" },
    { value: "vaapi", labelKey: "player.hwdecVaapi" },
    { value: "nvdec", labelKey: "player.hwdecNvdec" },
    { value: "no", labelKey: "player.hwdecNo" },
  ];
}

export const HWDEC_OPTIONS: HwdecOption[] = hwdecOptionsForPlatform();

export function sanitizeHwdecForPlatform(
  mode: unknown,
  platform: string = DeviceInfo.platform(),
): HwdecMode {
  if (typeof mode !== "string") return "auto-safe";
  const allowed = hwdecOptionsForPlatform(platform);
  return allowed.some((opt) => opt.value === mode) ? (mode as HwdecMode) : "auto-safe";
}

export interface CommonPlaybackPreferences {
  shaders?: ShaderPreferences;
  defaultVersionMode?: VersionSelectionMode;
  autoPlayNext: boolean;
  skipIntroEnabled: boolean;
  autoSkipIntro: boolean;
  autoPlayCountdownSeconds: number;
  autoPlayNoticeSeconds?: number;
}

export const DEFAULT_PLAYBACK_CACHE_MAX_MB = 150;
export const MIN_PLAYBACK_CACHE_MAX_MB = 32;
export const MAX_PLAYBACK_CACHE_MAX_MB = 2048;
export const PLAYBACK_CACHE_PRESETS_MB = [64, 150, 300, 512, 1024, 2048] as const;

export function sanitizeCacheMaxMb(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_PLAYBACK_CACHE_MAX_MB;
  }
  return Math.max(
    MIN_PLAYBACK_CACHE_MAX_MB,
    Math.min(MAX_PLAYBACK_CACHE_MAX_MB, Math.round(value)),
  );
}

export interface LocalPlaybackPreferences {
  separateWindow: boolean;
  hwdec: HwdecMode;
  cacheMaxMb?: number;
  subFontsDir: string;
  mpvConfigDir: string;
}

export interface PlaybackPreferences extends CommonPlaybackPreferences, LocalPlaybackPreferences {}

export const playbackSeparateWindow = signal(false);
export const playbackHwdec = signal<HwdecMode>("auto-safe");
export const playbackCacheMaxMb = signal<number>(DEFAULT_PLAYBACK_CACHE_MAX_MB);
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
export const playbackVersionMode = signal<VersionSelectionMode>("balanced");

export function snapshotCommonPlaybackPreferences(): CommonPlaybackPreferences {
  const shaders = playbackShaders();
  const isDefaultShaders =
    shaders.activePresetId === "off" &&
    Object.keys(shaders.builtinShortcuts).length === 0 &&
    shaders.customPresets.length === 0;
  return {
    ...(isDefaultShaders ? {} : { shaders }),
    ...(playbackVersionMode() === "balanced" ? {} : { defaultVersionMode: playbackVersionMode() }),
    autoPlayNext: playbackAutoPlayNext(),
    skipIntroEnabled: playbackSkipIntroEnabled(),
    autoSkipIntro: playbackAutoSkipIntro(),
    ...(playbackNoticeSeconds() === 15 ? {} : { autoPlayNoticeSeconds: playbackNoticeSeconds() }),
    autoPlayCountdownSeconds: playbackCountdownSeconds(),
  };
}

export function snapshotLocalPlaybackPreferences(): LocalPlaybackPreferences {
  return {
    separateWindow: playbackSeparateWindow(),
    hwdec: playbackHwdec(),
    ...(playbackCacheMaxMb() === DEFAULT_PLAYBACK_CACHE_MAX_MB
      ? {}
      : { cacheMaxMb: playbackCacheMaxMb() }),
    subFontsDir: playbackSubFontsDir(),
    mpvConfigDir: playbackMpvConfigDir(),
  };
}

export function snapshotPlaybackPreferences(): PlaybackPreferences {
  return {
    ...snapshotCommonPlaybackPreferences(),
    ...snapshotLocalPlaybackPreferences(),
  };
}

export function hydratePlaybackPreferences(
  common?: Partial<PlaybackPreferences> | null,
  local?: Partial<LocalPlaybackPreferences> | null,
): void {
  const resolvedLocal: Partial<LocalPlaybackPreferences> | null | undefined =
    local !== undefined ? local : common;
  const notice = common?.autoPlayNoticeSeconds ?? 15;
  const countdown = common?.autoPlayCountdownSeconds ?? 10;
  playbackNoticeSeconds.set(
    Number.isFinite(notice) ? Math.max(5, Math.min(180, Math.round(notice))) : 15,
  );
  playbackCountdownSeconds.set(
    Number.isFinite(countdown) ? Math.max(3, Math.min(30, Math.round(countdown))) : 10,
  );

  if (!common) {
    playbackShaders.set(defaultShaderPreferences());
    playbackVersionMode.set("balanced");
    playbackAutoPlayNext.set(true);
    playbackSkipIntroEnabled.set(true);
    playbackAutoSkipIntro.set(false);
  } else {
    playbackShaders.set(sanitizeShaderPreferences(common.shaders));
    playbackVersionMode.set(
      isVersionSelectionMode(common.defaultVersionMode) ? common.defaultVersionMode : "balanced",
    );
    playbackAutoPlayNext.set(typeof common.autoPlayNext === "boolean" ? common.autoPlayNext : true);
    playbackSkipIntroEnabled.set(
      typeof common.skipIntroEnabled === "boolean" ? common.skipIntroEnabled : true,
    );
    playbackAutoSkipIntro.set(
      typeof common.autoSkipIntro === "boolean" ? common.autoSkipIntro : false,
    );
  }

  playbackSeparateWindow.set(resolvedLocal?.separateWindow === true);
  if (!resolvedLocal) {
    playbackHwdec.set("auto-safe");
    playbackCacheMaxMb.set(DEFAULT_PLAYBACK_CACHE_MAX_MB);
    playbackSubFontsDir.set("");
    playbackMpvConfigDir.set("");
  } else {
    playbackHwdec.set(sanitizeHwdecForPlatform(resolvedLocal.hwdec));
    playbackCacheMaxMb.set(sanitizeCacheMaxMb(resolvedLocal.cacheMaxMb));
    playbackSubFontsDir.set(
      typeof resolvedLocal.subFontsDir === "string" ? resolvedLocal.subFontsDir : "",
    );
    playbackMpvConfigDir.set(
      typeof resolvedLocal.mpvConfigDir === "string" ? resolvedLocal.mpvConfigDir : "",
    );
  }
}
