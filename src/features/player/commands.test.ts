import { expect, test } from "nsh/test";
import { t } from "nsh/i18n";
import { buildLoadCommand, formatRouteSwitchNotice } from "./commands";
import type { ResolvedPlaybackPlan } from "../../lib/emby/playback";

function makePlan(overrides: Partial<ResolvedPlaybackPlan> = {}): ResolvedPlaybackPlan {
  return {
    itemId: "ep-1",
    title: "Show · S01E01",
    subtitle: "Pilot",
    mediaSourceId: "ms-1",
    playSessionId: "ps-1",
    streamUrl: "https://media.example.com/emby/Videos/ep-1/stream?Static=true",
    headers: { Authorization: "MediaBrowser Token=tok" },
    startSeconds: 12,
    durationSeconds: 1400,
    audioTracks: [],
    subtitleTracks: [],
    initialAudioMpvId: 2,
    initialSubtitleMpvId: "1",
    initialAudioEmbyIndex: 2,
    initialSubtitleEmbyIndex: 3,
    externalSubtitles: [
      {
        url: "https://media.example.com/emby/Videos/ep-1/ms-1/Subtitles/4/Stream.srt",
        title: "English SDH",
        lang: "eng",
        select: true,
        embyIndex: 4,
      },
    ],
    chapters: [],
    ...overrides,
  };
}

test("buildLoadCommand maps plan fields and external subtitles into the native load payload", () => {
  const plan = makePlan();
  const built = buildLoadCommand(plan, 7, 1);
  expect(built).not.toBeNull();
  expect(built?.key).toBe("7:1");
  expect(built?.args).toEqual({
    diagnosticId: 7,
    loadGeneration: 1,
    url: plan.streamUrl,
    headers: plan.headers,
    startSeconds: 12,
    audioTrack: 2,
    subtitleTrack: "1",
    externalSubtitles: [
      {
        url: "https://media.example.com/emby/Videos/ep-1/ms-1/Subtitles/4/Stream.srt",
        title: "English SDH",
        lang: "eng",
        select: true,
      },
    ],
    paused: false,
  });

  // Route switch keeps the same shape with updated URL/generation and subtitle selection.
  const switched = makePlan({
    streamUrl: "https://backup.example.com/emby/Videos/ep-1/stream?Static=true",
    loadGeneration: 2,
    startSeconds: 123.5,
    startPaused: true,
    initialSubtitleMpvId: "no",
    externalSubtitles: plan.externalSubtitles.map((sub) => ({ ...sub, select: false })),
  });
  const reload = buildLoadCommand(switched, 7, 2);
  expect(reload?.key).toBe("7:2");
  expect(reload?.args.url.startsWith("https://backup.example.com")).toBe(true);
  expect(reload?.args.subtitleTrack).toBe("no");
  expect(reload?.args.startSeconds).toBe(123.5);
  expect(reload?.args.paused).toBe(true);
  expect(reload?.args.externalSubtitles[0]?.select).toBe(false);

  // Missing plan produces no command.
  expect(buildLoadCommand(null, 7, 1)).toBeNull();
});

test("formatRouteSwitchNotice maps ok, identity mismatch, and failure results to localized text", () => {
  expect(formatRouteSwitchNotice({ ok: true, routeName: "Backup" })).toBe(
    t("routes.switched", { name: "Backup" }),
  );
  expect(formatRouteSwitchNotice({ ok: false, error: "identityMismatch" })).toBe(
    t("routes.switchFailed", { reason: t("routes.identityMismatch") }),
  );
  expect(formatRouteSwitchNotice({ ok: false, error: "unreachable" })).toBe(
    t("routes.switchFailed", { reason: "unreachable" }),
  );
  expect(formatRouteSwitchNotice({ ok: false })).toBeNull();
});
