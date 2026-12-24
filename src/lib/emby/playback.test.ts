import { expect, test } from "nsh/test";
import type { FetchLike } from "./client";
import type { EmbyMediaItem, EmbySessionAuth } from "./media";
import {
  buildDirectPlayUrl,
  buildExternalSubtitleUrl,
  createPlaybackReporter,
  fetchPlaybackInfo,
  resolvePlaybackPlan,
  secondsToTicks,
  ticksToSeconds,
} from "./playback";

const SESSION: EmbySessionAuth = {
  url: "https://media.example.com:8920/",
  userId: "u-1",
  token: "tok-xyz",
  deviceId: "dev-1",
  deviceName: "Arch-Desktop",
};

const SAMPLE_MOVIE: EmbyMediaItem = {
  Id: "mv-100",
  Name: "沙丘 2",
  OriginalTitle: "Dune: Part Two",
  Type: "Movie",
  RunTimeTicks: secondsToTicks(9972),
  UserData: { PlaybackPositionTicks: secondsToTicks(4468) },
  Chapters: [
    { StartPositionTicks: secondsToTicks(1200), Name: "沙漠行军" },
    { StartPositionTicks: 0, Name: "序幕" },
  ],
  MediaSources: [
    {
      Id: "src-4k",
      Name: "4K REMUX",
      Container: "mkv",
      MediaStreams: [
        { Index: 0, Type: "Video", Codec: "hevc", Width: 3840, Height: 2160 },
        { Index: 1, Type: "Audio", Codec: "truehd", Language: "eng", DisplayTitle: "英语 TrueHD 7.1", IsDefault: true },
        { Index: 2, Type: "Audio", Codec: "eac3", Language: "chi", DisplayTitle: "国语 EAC3 5.1" },
        { Index: 3, Type: "Subtitle", Codec: "ass", Language: "chi", DisplayTitle: "简英双语特效 · ASS", IsDefault: true },
        { Index: 4, Type: "Subtitle", Codec: "srt", Language: "eng", DisplayTitle: "English SDH · SRT", IsExternal: true },
      ],
    },
  ],
};

test("buildDirectPlayUrl and buildExternalSubtitleUrl construct static direct stream paths", () => {
  const url = buildDirectPlayUrl(SESSION, "mv-100", "src-4k", "ps-9");
  expect(url).toContain("https://media.example.com:8920/emby/Videos/mv-100/stream?");
  expect(url).toContain("Static=true");
  expect(url).toContain("MediaSourceId=src-4k");
  expect(url).toContain("PlaySessionId=ps-9");
  expect(url).toContain("api_key=tok-xyz");

  const subUrl = buildExternalSubtitleUrl(SESSION, "mv-100", "src-4k", {
    Index: 4,
    Type: "Subtitle",
    Codec: "ASS",
    IsExternal: true,
  });
  expect(subUrl).toBe(
    "https://media.example.com:8920/emby/Videos/mv-100/src-4k/Subtitles/4/Stream.ass?api_key=tok-xyz",
  );
});

test("resolvePlaybackPlan maps Emby streams to 1-based mpv ids, external subs, chapters, and start offset", () => {
  const plan = resolvePlaybackPlan(
    SESSION,
    SAMPLE_MOVIE,
    { PlaySessionId: "ps-live", MediaSources: SAMPLE_MOVIE.MediaSources },
    { sourceId: "src-4k", audioIndex: 2, subtitleIndex: 4, fromStart: false },
  );

  expect(plan.playSessionId).toBe("ps-live");
  expect(plan.startSeconds).toBe(4468);
  expect(plan.durationSeconds).toBe(9972);
  expect(plan.audioTracks.length).toBe(2);
  expect(plan.audioTracks[0]?.mpvId).toBe(1);
  expect(plan.audioTracks[1]?.mpvId).toBe(2);
  expect(plan.initialAudioMpvId).toBe(2);
  expect(plan.initialAudioEmbyIndex).toBe(2);

  // Selected subtitle is external (#4), so embedded sid starts as "no" and external sub has select=true
  expect(plan.initialSubtitleMpvId).toBe("no");
  expect(plan.externalSubtitles.length).toBe(1);
  expect(plan.externalSubtitles[0]?.select).toBe(true);
  expect(plan.externalSubtitles[0]?.embyIndex).toBe(4);

  // Chapters sorted ascending
  expect(plan.chapters.map((c) => c.name)).toEqual(["序幕", "沙漠行军"]);

  // fromStart overrides resume ticks
  const fromStartPlan = resolvePlaybackPlan(SESSION, SAMPLE_MOVIE, null, {
    fromStart: true,
    subtitleIndex: "off",
  });
  expect(fromStartPlan.startSeconds).toBe(0);
  expect(fromStartPlan.initialSubtitleMpvId).toBe("no");
  expect(fromStartPlan.externalSubtitles[0]?.select).toBe(false);
});

test("fetchPlaybackInfo posts DirectPlay DeviceProfile and createPlaybackReporter reports full lifecycle", async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  const fakeFetch: FetchLike = async (url, init) => {
    calls.push({
      url: String(url),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({ PlaySessionId: "ps-1", MediaSources: SAMPLE_MOVIE.MediaSources }),
    } as unknown as Response;
  };

  const info = await fetchPlaybackInfo(SESSION, "mv-100", { mediaSourceId: "src-4k" }, fakeFetch);
  expect(info.PlaySessionId).toBe("ps-1");
  expect(calls[0]?.method).toBe("POST");
  expect(calls[0]?.url).toContain("/emby/Items/mv-100/PlaybackInfo?");
  expect(calls[0]?.body).toContain("DirectPlayProfiles");

  let pos = 120;
  const reporter = createPlaybackReporter(
    SESSION,
    { itemId: "mv-100", mediaSourceId: "src-4k", playSessionId: "ps-1" },
    () => ({
      positionSeconds: pos,
      paused: false,
      muted: false,
      volume: 85,
      audioStreamIndex: 1,
      subtitleStreamIndex: 3,
    }),
    { intervalMs: 60_000, fetcher: fakeFetch },
  );

  await reporter.start();
  pos = 240;
  await reporter.reportEvent("Pause");
  pos = 300;
  await reporter.stop();
  await reporter.stop(); // idempotent second stop

  const endpoints = calls.slice(1).map((c) => c.url);
  expect(endpoints).toEqual([
    "https://media.example.com:8920/emby/Sessions/Playing",
    "https://media.example.com:8920/emby/Sessions/Playing/Progress",
    "https://media.example.com:8920/emby/Sessions/Playing/Stopped",
  ]);
  const stoppedBody = JSON.parse(calls[3]?.body ?? "{}") as { PositionTicks?: number };
  expect(ticksToSeconds(stoppedBody.PositionTicks)).toBe(300);
});
