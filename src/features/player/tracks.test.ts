import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import { resetAccountGenerations } from "../../lib/emby/sourceSession";
import type { ReporterStateSnapshot, ResolvedPlaybackPlan } from "../../lib/emby/playback";
import type { MpvTrackItem } from "./MpvSurface";
import {
  buildRuntimeTrackMapping,
  classifyAudioTrack,
  classifySubtitleTrack,
  clearSubtitleDelayBindings,
  getSubtitleDelay,
  resetSubtitleDelayOnSwitch,
  resolveReportedTrackIndices,
  selectPreferredTracks,
  setSubtitleDelay,
  type SubtitleDelayBindingKey,
} from "./tracks";
import {
  applyMpvTracks,
  clearSeriesTrackMemory,
  getSeriesTrackPreference,
  playbackDiagnosticId,
  playerLoadGeneration,
  playerSubtitleDelay,
  playerTrackMapping,
  recordSeriesTrackPreference,
  resetPlaybackStoreDepsForTest,
  setPlaybackStoreDepsForTest,
  setPlayerSubtitleDelay,
  startPlaybackSession,
  stopPlaybackSession,
} from "./store";

function makePlanWithDuplicateExternalSubs(): ResolvedPlaybackPlan {
  return {
    itemId: "ep-101",
    title: "Show · S01E01",
    subtitle: "Pilot",
    mediaSourceId: "ms-101",
    playSessionId: "ps-101",
    streamUrl: "https://media.example.com/emby/Videos/ep-101/stream?Static=true",
    headers: {},
    startSeconds: 0,
    durationSeconds: 1440,
    audioTracks: [
      { embyIndex: 1, mpvId: 1, label: "Japanese FLAC", language: "jpn", codec: "flac", isDefault: true },
      { embyIndex: 2, mpvId: 2, label: "English AAC", language: "eng", codec: "aac", isDefault: false },
    ],
    subtitleTracks: [
      { embyIndex: 3, mpvId: 1, label: "English SRT", language: "eng", codec: "srt", isExternal: false, isDefault: false },
      {
        embyIndex: 10,
        mpvId: null,
        label: "Chinese ASS",
        language: "zh",
        codec: "ass",
        isExternal: true,
        isDefault: true,
        externalUrl: "https://media.example.com/sub/10.ass",
      },
      {
        embyIndex: 11,
        mpvId: null,
        label: "Chinese ASS",
        language: "zh",
        codec: "ass",
        isExternal: true,
        isDefault: false,
        externalUrl: "https://media.example.com/sub/11.ass",
      },
    ],
    initialAudioMpvId: 1,
    initialSubtitleMpvId: "no",
    initialAudioEmbyIndex: 1,
    initialSubtitleEmbyIndex: 10,
    externalSubtitles: [
      {
        url: "https://media.example.com/sub/10.ass",
        title: "Chinese ASS",
        lang: "zh",
        select: true,
        embyIndex: 10,
      },
      {
        url: "https://media.example.com/sub/11.ass",
        title: "Chinese ASS",
        lang: "zh",
        select: false,
        embyIndex: 11,
      },
    ],
    chapters: [],
  };
}

test("runtime track mapping disambiguates duplicate external subtitle titles, omits unmatched tracks, and only maps 'no' to -1", () => {
  const plan = makePlanWithDuplicateExternalSubs();
  const liveTracks: MpvTrackItem[] = [
    { id: 1, type: "audio", title: "Japanese FLAC", lang: "jpn", codec: "flac", selected: true, external: false },
    { id: 2, type: "audio", title: "English AAC", lang: "eng", codec: "aac", selected: false, external: false },
    { id: 1, type: "sub", title: "English SRT", lang: "eng", codec: "subrip", selected: false, external: false },
    // Two external subtitles with identical titles loaded in order
    { id: 2, type: "sub", title: "Chinese ASS", lang: "zh", codec: "ass", selected: false, external: true },
    { id: 3, type: "sub", title: "Chinese ASS", lang: "zh", codec: "ass", selected: true, external: true },
    // Extra local external subtitle not present in plan.externalSubtitles
    { id: 4, type: "sub", title: "Local Fansub", lang: "zh", codec: "ass", selected: false, external: true },
  ];

  const mapping = buildRuntimeTrackMapping(plan, liveTracks);

  // Embedded tracks map strictly by mpvId
  expect(resolveReportedTrackIndices(mapping, 1, "1")).toEqual({
    audioStreamIndex: 1,
    subtitleStreamIndex: 3,
  });

  // Duplicate-title external subtitles disambiguate cleanly by load order
  expect(resolveReportedTrackIndices(mapping, 2, "2")).toEqual({
    audioStreamIndex: 2,
    subtitleStreamIndex: 10,
  });
  expect(resolveReportedTrackIndices(mapping, 2, "3")).toEqual({
    audioStreamIndex: 2,
    subtitleStreamIndex: 11,
  });

  // Unmatched external or unknown live track returns undefined (NEVER stale initial index 10 or 1)
  expect(resolveReportedTrackIndices(mapping, 99, "4")).toEqual({
    audioStreamIndex: undefined,
    subtitleStreamIndex: undefined,
  });
  expect(resolveReportedTrackIndices(null, 1, "2")).toEqual({
    audioStreamIndex: undefined,
    subtitleStreamIndex: undefined,
  });

  // Only explicit "no" reports -1
  expect(resolveReportedTrackIndices(mapping, 1, "no")).toEqual({
    audioStreamIndex: 1,
    subtitleStreamIndex: -1,
  });
  expect(resolveReportedTrackIndices(null, null, "no")).toEqual({
    audioStreamIndex: undefined,
    subtitleStreamIndex: -1,
  });
});

test("track role and format classification separates commentary audio, forced/SDH/commentary subtitles, and ranks ASS > SRT > PGS > other", () => {
  const normalJa = classifyAudioTrack({
    title: "Japanese 5.1 FLAC",
    language: "jpn",
    isDefault: true,
  });
  expect(normalJa).toEqual({ language: "ja", isCommentary: false, isDefault: true });

  const engCommentary = classifyAudioTrack({
    title: "Director's Commentary",
    language: "eng",
    isDefault: false,
  });
  expect(engCommentary).toEqual({ language: "en", isCommentary: true, isDefault: false });

  const zhCommentary = classifyAudioTrack({
    title: "导演评论音轨",
    language: "chi",
    isDefault: false,
  });
  expect(zhCommentary).toEqual({ language: "zh", isCommentary: true, isDefault: false });

  const hansAss = classifySubtitleTrack({
    title: "简体中文特效",
    language: "zh-CN",
    codec: "ass",
  });
  const hansSrt = classifySubtitleTrack({
    title: "简体中文",
    language: "chs",
    codec: "subrip",
  });
  const hansPgs = classifySubtitleTrack({
    title: "简体中文 PGS",
    language: "zh-Hans",
    codec: "pgssub",
  });
  const hansVob = classifySubtitleTrack({
    title: "简体中文",
    language: "zh-Hans",
    codec: "dvdsub",
  });

  expect(hansAss.language).toBe("zh");
  expect(hansAss.script).toBe("zh-hans");
  expect(hansAss.role).toBe("full");
  expect(hansAss.isCommentary).toBe(false);
  expect(hansAss.formatRank).toBeGreaterThan(hansSrt.formatRank);
  expect(hansSrt.formatRank).toBeGreaterThan(hansPgs.formatRank);
  expect(hansPgs.formatRank).toBeGreaterThan(hansVob.formatRank);

  const hant = classifySubtitleTrack({
    title: "繁體中文",
    language: "zh-TW",
    codec: "ass",
  });
  expect(hant.script).toBe("zh-hant");
  expect(hant.role).toBe("full");

  const bilingual = classifySubtitleTrack({
    title: "简英双语特效",
    language: "chi",
    codec: "ass",
  });
  expect(bilingual.script).toBe("bilingual");
  expect(bilingual.role).toBe("full");

  const forced = classifySubtitleTrack({
    title: "Signs & Songs (Forced)",
    language: "eng",
    codec: "ass",
  });
  expect(forced.role).toBe("forced");

  const sdh = classifySubtitleTrack({
    title: "English [SDH]",
    language: "eng",
    codec: "srt",
  });
  expect(sdh.role).toBe("sdh");

  const subCommentary = classifySubtitleTrack({
    title: "Director Commentary Subtitles",
    language: "eng",
    codec: "srt",
  });
  expect(subCommentary.isCommentary).toBe(true);
});

test("selectPreferredTracks enforces priority episodeManual > seriesMemory > globalPreference > serverDefault, explicit off, and format ranking", () => {
  const audioTracks = [
    { embyIndex: 1, label: "English Commentary", language: "eng", isDefault: true },
    { embyIndex: 2, label: "Japanese 5.1", language: "jpn", isDefault: false },
    { embyIndex: 3, label: "English 5.1", language: "eng", isDefault: false },
  ];
  const subtitleTracks = [
    { embyIndex: 10, label: "简体中文 Forced", language: "zh-Hans", codec: "ass", isDefault: true },
    { embyIndex: 11, label: "简体中文 PGS", language: "zh-Hans", codec: "pgssub", isDefault: false },
    { embyIndex: 12, label: "简体中文 SRT", language: "zh-Hans", codec: "srt", isDefault: false },
    { embyIndex: 13, label: "简体中文 ASS", language: "zh-Hans", codec: "ass", isDefault: false },
    { embyIndex: 14, label: "English SDH", language: "eng", codec: "srt", isDefault: false },
    { embyIndex: 15, label: "English Full", language: "eng", codec: "srt", isDefault: false },
  ];

  // serverDefault skips commentary audio & forced subtitle when normal/full tracks exist
  const serverDef = selectPreferredTracks({ audioTracks, subtitleTracks });
  expect(serverDef.audioEmbyIndex).toBe(2);
  expect(serverDef.audioSource).toBe("serverDefault");
  expect(serverDef.subtitleEmbyIndex).toBe(13);
  expect(serverDef.subtitleSource).toBe("serverDefault");

  // globalPreference prefers zh-hans full -> picks ASS (13) over SRT (12), PGS (11), and Forced (10)
  const globalRes = selectPreferredTracks({
    audioTracks,
    subtitleTracks,
    globalPreference: {
      audio: { language: "en" },
      subtitle: { language: "zh", script: "zh-hans" },
    },
  });
  expect(globalRes.audioEmbyIndex).toBe(3); // skips commentary (1)
  expect(globalRes.audioSource).toBe("globalPreference");
  expect(globalRes.subtitleEmbyIndex).toBe(13);
  expect(globalRes.subtitleSource).toBe("globalPreference");

  // seriesMemory overrides globalPreference
  const seriesRes = selectPreferredTracks({
    audioTracks,
    subtitleTracks,
    seriesMemory: {
      audio: { language: "ja" },
      subtitle: { language: "en" },
    },
    globalPreference: {
      audio: { language: "en" },
      subtitle: { language: "zh", script: "zh-hans" },
    },
  });
  expect(seriesRes.audioEmbyIndex).toBe(2);
  expect(seriesRes.audioSource).toBe("seriesMemory");
  expect(seriesRes.subtitleEmbyIndex).toBe(15); // skips English SDH (14)
  expect(seriesRes.subtitleSource).toBe("seriesMemory");

  // episodeManual overrides seriesMemory and globalPreference
  const manualRes = selectPreferredTracks({
    audioTracks,
    subtitleTracks,
    episodeManual: {
      audio: { embyIndex: 1 },
      subtitle: { embyIndex: 12 },
    },
    seriesMemory: {
      audio: { language: "ja" },
      subtitle: { language: "en" },
    },
    globalPreference: {
      audio: { language: "en" },
      subtitle: { language: "zh", script: "zh-hans" },
    },
  });
  expect(manualRes.audioEmbyIndex).toBe(1);
  expect(manualRes.audioSource).toBe("episodeManual");
  expect(manualRes.subtitleEmbyIndex).toBe(12);
  expect(manualRes.subtitleSource).toBe("episodeManual");

  // Explicit "off" ALWAYS overrides default subtitle tracks
  const explicitOff = selectPreferredTracks({
    audioTracks,
    subtitleTracks,
    globalPreference: {
      subtitle: { mode: "off" },
    },
  });
  expect(explicitOff.subtitleEmbyIndex).toBe("off");
  expect(explicitOff.subtitleSource).toBe("globalPreference");
});

test("series memory does not get overwritten when episode 2 lacks zh-hans so episode 3 re-matches zh-hans", () => {
  clearSeriesTrackMemory();
  const seriesKey = "srv-1::user-1::series-42";
  recordSeriesTrackPreference(seriesKey, {
    audio: { language: "ja" },
    subtitle: { language: "zh", script: "zh-hans" },
  });

  const audioTracks = [{ embyIndex: 1, label: "Japanese", language: "jpn", isDefault: true }];

  // Episode 2 lacks zh-hans, only has zh-hant ASS and English SRT
  const ep2Result = selectPreferredTracks({
    audioTracks,
    subtitleTracks: [
      { embyIndex: 20, label: "繁體中文 ASS", language: "zh-TW", codec: "ass", isDefault: false },
      { embyIndex: 21, label: "English SRT", language: "eng", codec: "srt", isDefault: true },
    ],
    seriesMemory: getSeriesTrackPreference(seriesKey),
  });
  expect(ep2Result.subtitleEmbyIndex).toBe(20);
  expect(ep2Result.subtitleSource).toBe("fallback");
  expect(ep2Result.subtitleFallbackReason).toBeTruthy();

  // Series memory remains intact (still prefers zh-hans)
  expect(getSeriesTrackPreference(seriesKey)?.subtitle).toEqual({
    language: "zh",
    script: "zh-hans",
  });

  // Episode 3 has zh-hans again -> automatically matches zh-hans without fallback
  const ep3Result = selectPreferredTracks({
    audioTracks,
    subtitleTracks: [
      { embyIndex: 30, label: "繁體中文 ASS", language: "zh-TW", codec: "ass", isDefault: false },
      { embyIndex: 31, label: "简体中文 ASS", language: "zh-CN", codec: "ass", isDefault: false },
      { embyIndex: 32, label: "English SRT", language: "eng", codec: "srt", isDefault: true },
    ],
    seriesMemory: getSeriesTrackPreference(seriesKey),
  });
  expect(ep3Result.subtitleEmbyIndex).toBe(31);
  expect(ep3Result.subtitleSource).toBe("seriesMemory");
  expect(ep3Result.subtitleFallbackReason).toBeUndefined();

  clearSeriesTrackMemory();
});

test("per-file subtitle delay bindings reset to 0 on episode/cut change unless carryOver is true", () => {
  clearSubtitleDelayBindings();

  const ep1CutA: SubtitleDelayBindingKey = {
    sourceItemKey: "srv-1::user-1::ep-1",
    mediaSourceId: "ms-cut-a",
    embyIndex: 10,
  };
  const ep1CutB: SubtitleDelayBindingKey = {
    sourceItemKey: "srv-1::user-1::ep-1",
    mediaSourceId: "ms-cut-b",
    embyIndex: 10,
  };
  const ep2: SubtitleDelayBindingKey = {
    sourceItemKey: "srv-1::user-1::ep-2",
    mediaSourceId: "ms-ep-2",
    embyIndex: 10,
  };

  expect(setSubtitleDelay(ep1CutA, 0.75)).toBe(0.75);
  expect(getSubtitleDelay(ep1CutA)).toBe(0.75);

  // Staying on the same key preserves the delay
  expect(resetSubtitleDelayOnSwitch(ep1CutA, { ...ep1CutA })).toBe(0.75);

  // Switching to a different cut resets to 0 by default
  expect(resetSubtitleDelayOnSwitch(ep1CutA, ep1CutB)).toBe(0);
  expect(getSubtitleDelay(ep1CutB)).toBe(0);
  // Original file's stored binding is untouched
  expect(getSubtitleDelay(ep1CutA)).toBe(0.75);

  // Switching to a different episode resets to 0 by default
  expect(resetSubtitleDelayOnSwitch(ep1CutA, ep2)).toBe(0);
  expect(getSubtitleDelay(ep2)).toBe(0);

  // Switching with carryOver = true transfers the previous delay
  expect(resetSubtitleDelayOnSwitch(ep1CutA, ep2, true)).toBe(0.75);
  expect(getSubtitleDelay(ep2)).toBe(0.75);

  clearSubtitleDelayBindings();
});

test("store playback reporter uses RuntimeTrackMapping for external subtitles and resets delay/mapping across sessions", async () => {
  const srvId = `srv-c1-track-map-${Date.now()}`;
  const credId = crypto.randomUUID();
  expect(saveCredential(credId, { type: "token", token: "token-c1" })).toBe(true);
  expect(
    saveMediaServer({
      id: srvId,
      externalId: "ext-c1",
      name: "C1 Test Server",
      url: "https://c1.example.com",
      userId: "user-c1",
      username: "alice",
      kind: "emby",
      credentialId: credId,
    }),
  ).toBe(true);
  persistActiveSourceRef({ id: srvId, kind: "emby" });
  reloadSourcesFromStore();

  let capturedGetSnapshot: (() => ReporterStateSnapshot) | null = null;
  setPlaybackStoreDepsForTest({
    fetchPlaybackInfo: async (_session, itemId) => ({
      PlaySessionId: `ps-${itemId}`,
      MediaSources: [
        {
          Id: `ms-${itemId}`,
          MediaStreams: [
            { Type: "Audio", Index: 1, Language: "jpn", DisplayTitle: "Japanese", IsDefault: true },
            {
              Type: "Subtitle",
              Index: 10,
              Language: "zh",
              Codec: "ass",
              DisplayTitle: "Chinese ASS",
              IsExternal: true,
              IsDefault: true,
            },
            {
              Type: "Subtitle",
              Index: 11,
              Language: "zh",
              Codec: "ass",
              DisplayTitle: "Chinese ASS",
              IsExternal: true,
              IsDefault: false,
            },
          ],
        },
      ],
    }),
    fetchSkipSegments: async () => [],
    fetchSeriesEpisodes: async () => [],
    createPlaybackReporter: (_session, _plan, getSnapshot) => {
      capturedGetSnapshot = getSnapshot;
      return {
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      };
    },
  });

  try {
    await startPlaybackSession({
      Id: "ep-c1-1",
      Name: "Episode 1",
      Type: "Episode",
      RunTimeTicks: 14_400_000_000,
    });

    // Before mpv tracks arrive, mapping is null -> unmatched audio reports undefined, "no" sub reports -1
    expect(playerTrackMapping()).toBeNull();
    expect(capturedGetSnapshot).not.toBeNull();
    const initialSnap = capturedGetSnapshot!();
    expect(initialSnap.audioStreamIndex).toBeUndefined();
    expect(initialSnap.subtitleStreamIndex).toBe(-1);

    // Receive live tracks with two duplicate-title external subtitles, selecting the 2nd one (id=2 -> embyIndex=11)
    applyMpvTracks({
      diagnosticId: playbackDiagnosticId(),
      loadGeneration: playerLoadGeneration(),
      tracks: [
        { id: 1, type: "audio", title: "Japanese", lang: "jpn", selected: true, external: false },
        { id: 1, type: "sub", title: "Chinese ASS", lang: "zh", selected: false, external: true },
        { id: 2, type: "sub", title: "Chinese ASS", lang: "zh", selected: true, external: true },
        { id: 3, type: "sub", title: "Local Unmapped", lang: "zh", selected: false, external: true },
      ],
    });

    expect(playerTrackMapping()?.subtitleByMpvId.get("1")).toBe(10);
    expect(playerTrackMapping()?.subtitleByMpvId.get("2")).toBe(11);
    expect(capturedGetSnapshot!().audioStreamIndex).toBe(1);
    expect(capturedGetSnapshot!().subtitleStreamIndex).toBe(11);

    // Adjust subtitle delay for episode 1
    expect(setPlayerSubtitleDelay(0.5)).toBe(0.5);
    expect(playerSubtitleDelay()).toBe(0.5);

    // Select unmapped local subtitle (id=3) -> must report undefined, NEVER stale initial index 10
    applyMpvTracks({
      diagnosticId: playbackDiagnosticId(),
      loadGeneration: playerLoadGeneration(),
      tracks: [
        { id: 1, type: "audio", title: "Japanese", lang: "jpn", selected: true, external: false },
        { id: 1, type: "sub", title: "Chinese ASS", lang: "zh", selected: false, external: true },
        { id: 2, type: "sub", title: "Chinese ASS", lang: "zh", selected: false, external: true },
        { id: 3, type: "sub", title: "Local Unmapped", lang: "zh", selected: true, external: true },
      ],
    });
    expect(capturedGetSnapshot!().subtitleStreamIndex).toBeUndefined();

    // Switching to episode 2 resets mapping and subtitle delay to 0
    await startPlaybackSession({
      Id: "ep-c1-2",
      Name: "Episode 2",
      Type: "Episode",
      RunTimeTicks: 14_400_000_000,
    });
    expect(playerTrackMapping()).toBeNull();
    expect(playerSubtitleDelay()).toBe(0);

    await stopPlaybackSession();
    expect(playerTrackMapping()).toBeNull();
    expect(playerSubtitleDelay()).toBe(0);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    clearSubtitleDelayBindings();
    deleteCredential(credId);
    StateStore.purgeSource(srvId);
    resetAccountGenerations();
    reloadSourcesFromStore();
  }
});
