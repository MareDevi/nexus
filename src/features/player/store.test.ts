import { expect, test } from "nsh/test";
import {
  applyMpvTracks,
  clearOsdHideTimer,
  findActiveChapter,
  formatCacheSizeMb,
  formatPlaybackClock,
  formatResolutionTag,
  playerOsdVisible,
  playerSelectedAudioId,
  playerSelectedSubId,
  resolvePlayerShortcut,
  setActivePlayerPopover,
  setPointerInOsd,
} from "./store";

test("formatPlaybackClock, formatResolutionTag, and formatCacheSizeMb format HUD metrics", () => {
  expect(formatPlaybackClock(0)).toBe("00:00");
  expect(formatPlaybackClock(75)).toBe("01:15");
  expect(formatPlaybackClock(4468)).toBe("01:14:28");

  expect(formatResolutionTag(3840, 2160)).toBe("4K");
  expect(formatResolutionTag(1920, 1080)).toBe("1080p");
  expect(formatResolutionTag(1280, 720)).toBe("720p");

  expect(formatCacheSizeMb(128 * 1024 * 1024)).toBe("128 MB");
  expect(formatCacheSizeMb(2.5 * 1024 * 1024)).toBe("2.5 MB");
});

test("findActiveChapter picks the latest chapter at or before current playback position", () => {
  const chapters = [
    { index: 0, name: "序幕", startSeconds: 0 },
    { index: 1, name: "抵达厄拉科斯", startSeconds: 600 },
    { index: 2, name: "骑乘沙虫", startSeconds: 3200 },
  ];
  expect(findActiveChapter(chapters, 120)?.name).toBe("序幕");
  expect(findActiveChapter(chapters, 600)?.name).toBe("抵达厄拉科斯");
  expect(findActiveChapter(chapters, 4100)?.name).toBe("骑乘沙虫");
  expect(findActiveChapter([], 100)).toBeNull();
});

test("resolvePlayerShortcut maps Space, arrows, M, F, I, and Escape cleanly", () => {
  expect(resolvePlayerShortcut(" ")).toEqual({ type: "togglePause" });
  expect(resolvePlayerShortcut("ArrowLeft")).toEqual({ type: "seekRelative", seconds: -10 });
  expect(resolvePlayerShortcut("ArrowRight")).toEqual({ type: "seekRelative", seconds: 10 });
  expect(resolvePlayerShortcut("ArrowUp")).toEqual({ type: "volumeDelta", delta: 5 });
  expect(resolvePlayerShortcut("ArrowDown")).toEqual({ type: "volumeDelta", delta: -5 });
  expect(resolvePlayerShortcut("m")).toEqual({ type: "toggleMute" });
  expect(resolvePlayerShortcut("F")).toEqual({ type: "toggleFullscreen" });
  expect(resolvePlayerShortcut("i")).toEqual({ type: "toggleStats" });
  expect(resolvePlayerShortcut("Escape")).toEqual({ type: "escape" });
  expect(resolvePlayerShortcut("z")).toBeNull();
});

test("applyMpvTracks syncs selected audio/sub track ids and OSD hover/popover keeps OSD visible", () => {
  applyMpvTracks([
    { id: 1, type: "audio", title: "英语 TrueHD", selected: false, external: false },
    { id: 2, type: "audio", title: "国语 EAC3", selected: true, external: false },
    { id: 1, type: "sub", title: "简英特效 ASS", selected: true, external: false },
  ]);
  expect(playerSelectedAudioId()).toBe(2);
  expect(playerSelectedSubId()).toBe("1");

  setPointerInOsd(true);
  expect(playerOsdVisible()).toBe(true);
  setActivePlayerPopover("tracks");
  expect(playerOsdVisible()).toBe(true);
  setActivePlayerPopover(null);
  setPointerInOsd(false);
  clearOsdHideTimer();
});
