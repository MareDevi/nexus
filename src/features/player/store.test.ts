import { expect, test } from "nsh/test";
import {
  activeVisibleSkipSegment,
  applyMpvTracks,
  clearOsdHideTimer,
  clearOsdHoverRegion,
  dismissSkipSegment,
  findActiveChapter,
  formatCacheSizeMb,
  formatMpvKeyName,
  formatPlaybackClock,
  formatResolutionTag,
  hasMeaningfulPointerMove,
  playerDismissedSkipKey,
  playerOsdVisible,
  playerPointerInOsd,
  playerSelectedAudioId,
  playerSelectedSubId,
  playerSkipSegments,
  pokePlayerOsd,
  resetOsdInteractionState,
  resolvePlayerShortcut,
  rewritePlanForRoute,
  setActivePlayerPopover,
  setOsdFocus,
  setPointerInOsd,
} from "./store";
import {
  hydratePlaybackPreferences,
  snapshotPlaybackPreferences,
} from "./preferences";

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
  expect(resolvePlayerShortcut("Enter")).toEqual({ type: "skipActiveSegment" });
  expect(resolvePlayerShortcut("Escape")).toEqual({ type: "escape" });
  expect(resolvePlayerShortcut("z")).toBeNull();

  expect(formatMpvKeyName({ key: "1", modifiers: { control: true } })).toBe("Ctrl+1");
  expect(formatMpvKeyName({ key: "0", modifiers: { control: true } })).toBe("Ctrl+0");
  expect(formatMpvKeyName({ key: "S", modifiers: { control: true, shift: true } })).toBe(
    "Ctrl+Shift+s",
  );
  expect(formatMpvKeyName({ key: "g", modifiers: {} })).toBe("g");
  expect(formatMpvKeyName({ key: "F1", modifiers: {} })).toBe("F1");
  expect(formatMpvKeyName({ key: "Control", modifiers: { control: true } })).toBeNull();
});

test("activeVisibleSkipSegment respects dismissal and playbackPreferences round-trips", () => {
  hydratePlaybackPreferences({
    hwdec: "vaapi",
    subFontsDir: "/usr/share/fonts/anime",
    mpvConfigDir: "/home/maredevi/.config/mpv",
    autoPlayNext: true,
    skipIntroEnabled: true,
    autoSkipIntro: false,
    autoPlayCountdownSeconds: 8,
  });
  expect(snapshotPlaybackPreferences()).toEqual({
    hwdec: "vaapi",
    subFontsDir: "/usr/share/fonts/anime",
    mpvConfigDir: "/home/maredevi/.config/mpv",
    autoPlayNext: true,
    skipIntroEnabled: true,
    autoSkipIntro: false,
    autoPlayCountdownSeconds: 8,
  });

  const seg = { kind: "intro" as const, startSeconds: 50, endSeconds: 140, label: "跳过片头" };
  playerSkipSegments.set([seg]);
  playerDismissedSkipKey.set(null);
  expect(activeVisibleSkipSegment(65)?.label).toBe("跳过片头");
  dismissSkipSegment(seg);
  expect(activeVisibleSkipSegment(65)).toBeNull();

  playerSkipSegments.set([]);
  playerDismissedSkipKey.set(null);
  hydratePlaybackPreferences(null);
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

test("OSD interaction state tracks multiple hover regions, resets cleanly, and ignores zero-delta pointer moves", async () => {
  resetOsdInteractionState();
  setPointerInOsd(true, "top");
  setPointerInOsd(true, "bottom");
  setPointerInOsd(false, "top");
  expect(playerPointerInOsd()).toBe(true);
  setPointerInOsd(false, "bottom");
  expect(playerPointerInOsd()).toBe(false);

  setPointerInOsd(true, "bottom");
  setOsdFocus(true);
  resetOsdInteractionState();
  expect(playerPointerInOsd()).toBe(false);

  pokePlayerOsd(10);
  expect(playerOsdVisible()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(playerOsdVisible()).toBe(false);

  // Calling setPointerInOsd(false) for a non-hovered region or clearing on unmount must NOT wake a hidden OSD.
  setPointerInOsd(false, "top");
  expect(playerOsdVisible()).toBe(false);
  clearOsdHoverRegion("bottom");
  expect(playerOsdVisible()).toBe(false);

  expect(hasMeaningfulPointerMove(null, { x: 100, y: 100 })).toBe(true);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 100, y: 100 })).toBe(false);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 101, y: 100.5 })).toBe(false);
  expect(hasMeaningfulPointerMove({ x: 100, y: 100 }, { x: 103, y: 100 })).toBe(true);
  clearOsdHideTimer();
});

test("rewritePlanForRoute rewrites stream and external subtitle URLs while preserving resume position", () => {
  const plan = {
    itemId: "ep-1",
    title: "Test",
    subtitle: "",
    playSessionId: "sess-1",
    mediaSourceId: "ms-1",
    streamUrl: "https://hk.example.com/emby/Videos/ep-1/stream?Static=true",
    headers: {},
    startSeconds: 0,
    durationSeconds: 1400,
    audioTracks: [],
    subtitleTracks: [],
    externalSubtitles: [
      {
        embyIndex: 2,
        url: "https://hk.example.com/emby/Videos/ep-1/ms-1/Subtitles/2/Stream.ass",
        title: "CHS",
        lang: "zh",
        select: true,
      },
    ],
    chapters: [],
    initialAudioMpvId: 1,
    initialSubtitleMpvId: "no",
    initialAudioEmbyIndex: 1,
    initialSubtitleEmbyIndex: -1,
  };

  const rewritten = rewritePlanForRoute(
    plan,
    "https://hk.example.com",
    "https://us.example.com:8920",
    345.5,
  );
  expect(rewritten.streamUrl).toBe("https://us.example.com:8920/emby/Videos/ep-1/stream?Static=true");
  expect(rewritten.externalSubtitles[0]?.url).toBe(
    "https://us.example.com:8920/emby/Videos/ep-1/ms-1/Subtitles/2/Stream.ass",
  );
  expect(rewritten.startSeconds).toBe(345.5);
  expect(rewritten.playSessionId).toBe("sess-1");
});
