import { expect, test } from "nsh/test";
import type { MediaItem } from "../../lib/mediabrowser/media";
import type { SourceIdentity } from "../../sources/catalog";
import {
  buildCandidatesFromItem,
  DEFAULT_THROUGHPUT_MAX_AGE_MS,
  evaluateVersionDecision,
  isCrossServerEpisodeTransition,
  mergeSeriesEpisodesUnion,
  type ThroughputSample,
  type VersionCandidate,
} from "./versionDecision";

const HOME_SOURCE: SourceIdentity = {
  sourceId: "srv-home",
  sourceName: "Home NAS",
  serverKind: "emby",
  userId: "u-home",
};

const REMOTE_SOURCE: SourceIdentity = {
  sourceId: "srv-remote",
  sourceName: "Remote Cloud",
  serverKind: "jellyfin",
  userId: "u-remote",
};

function buildThreeVersionMovieItem(): MediaItem {
  return {
    Id: "movie-dune",
    Name: "Dune",
    Type: "Movie",
    ProductionYear: 2021,
    ProviderIds: { Tmdb: "438631" },
    RunTimeTicks: 155 * 60 * 10_000_000,
    MediaSources: [
      {
        Id: "ms-a-82",
        Name: "Remux 4K HDR10 TrueHD",
        Container: "mkv",
        Bitrate: 82_000_000,
        Size: 75_000_000_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "hevc",
            Width: 3840,
            Height: 2160,
            VideoRange: "HDR10",
            BitDepth: 10,
          },
          {
            Index: 1,
            Type: "Audio",
            Codec: "truehd",
            Language: "eng",
            Channels: 8,
            DisplayTitle: "English TrueHD 7.1 Atmos",
            IsDefault: true,
          },
        ],
      },
      {
        Id: "ms-b-26",
        Name: "WEB-DL 4K HDR10 E-AC-3",
        Container: "mkv",
        Bitrate: 26_000_000,
        Size: 22_000_000_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "hevc",
            Width: 3840,
            Height: 2160,
            VideoRange: "HDR10",
            BitDepth: 10,
          },
          {
            Index: 1,
            Type: "Audio",
            Codec: "eac3",
            Language: "eng",
            Channels: 6,
            DisplayTitle: "English E-AC-3 5.1",
            IsDefault: true,
          },
        ],
      },
      {
        Id: "ms-c-9",
        Name: "1080p SDR Mandarin AAC",
        Container: "mp4",
        Bitrate: 9_000_000,
        Size: 7_500_000_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "h264",
            Width: 1920,
            Height: 1080,
            VideoRange: "SDR",
            BitDepth: 8,
          },
          {
            Index: 1,
            Type: "Audio",
            Codec: "aac",
            Language: "zh",
            Channels: 2,
            DisplayTitle: "Mandarin AAC 2.0",
            IsDefault: true,
          },
        ],
      },
    ],
  };
}

test("3-version movie at 45 Mbps: balanced, hard constraints, conflict, explicit override, quality & audio modes", () => {
  const now = 1_700_000_000_000;
  const throughput: Record<string, ThroughputSample> = {
    [HOME_SOURCE.sourceId]: { mbps: 45, sampledAt: now - 60_000 },
  };
  const candidates: VersionCandidate[] = buildCandidatesFromItem(
    HOME_SOURCE,
    buildThreeVersionMovieItem(),
  );
  expect(candidates.length).toBe(3);

  // 1. Balanced selects B (26 Mbps, sufficient headroom at 45 Mbps: 26 * 1.3 = 33.8 <= 45)
  const balanced = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    throughputMbpsBySource: throughput,
    now,
  });
  expect(balanced.status).toBe("selected");
  expect(balanced.selected?.candidate.mediaSourceId).toBe("ms-b-26");
  expect(balanced.selected?.bandwidthStatus).toBe("sufficient");
  expect(balanced.selectionOrigin).toBe("recommended");
  expect(balanced.shouldPromptCompare).toBe(false);

  // 2. Hard constraint requiredAudioLanguage: "zh" selects C (9 Mbps)
  const zhOnly = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    constraints: { requiredAudioLanguage: "zh" },
    throughputMbpsBySource: throughput,
    now,
  });
  expect(zhOnly.status).toBe("selected");
  expect(zhOnly.selected?.candidate.mediaSourceId).toBe("ms-c-9");
  expect(zhOnly.selected?.recommendedAudioIndex).toBe(1);

  // 3. Conflicting hard constraints (4K + Mandarin) returns status "conflict" without silent relaxation
  const conflict = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    constraints: { minHeight: 2160, requiredAudioLanguage: "zh" },
    throughputMbpsBySource: throughput,
    now,
  });
  expect(conflict.status).toBe("conflict");
  expect(conflict.selected).toBe(null);
  expect(conflict.selectionOrigin).toBe("none");
  expect(conflict.conflicts).toContain("audioLanguage:zh");
  expect(conflict.conflicts).toContain("minHeight:2160");

  // 4. Explicit selection of A (82 Mbps) stays selected and does NOT jump back to B
  const candA = candidates.find((c) => c.mediaSourceId === "ms-a-82")!;
  const candB = candidates.find((c) => c.mediaSourceId === "ms-b-26")!;
  const explicitA = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    explicitKey: candA.key,
    throughputMbpsBySource: throughput,
    now,
  });
  expect(explicitA.status).toBe("selected");
  expect(explicitA.selected?.candidate.mediaSourceId).toBe("ms-a-82");
  expect(explicitA.selected?.bandwidthStatus).toBe("risk");
  expect(explicitA.selectionOrigin).toBe("explicit");

  // Switching explicit selection back to B updates decision cleanly
  const explicitB = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    explicitKey: candB.key,
    throughputMbpsBySource: throughput,
    now,
  });
  expect(explicitB.status).toBe("selected");
  expect(explicitB.selected?.candidate.mediaSourceId).toBe("ms-b-26");
  expect(explicitB.selectionOrigin).toBe("explicit");

  // 5. Quality mode allows A (82 Mbps) first with "risk" bandwidth status
  const quality = evaluateVersionDecision(candidates, {
    mode: "quality",
    intent: "fromStart",
    throughputMbpsBySource: throughput,
    now,
  });
  expect(quality.status).toBe("selected");
  expect(quality.selected?.candidate.mediaSourceId).toBe("ms-a-82");
  expect(quality.selected?.bandwidthStatus).toBe("risk");

  // 6. Audio mode selects A (TrueHD 7.1) first even with "risk" bandwidth status
  const audioMode = evaluateVersionDecision(candidates, {
    mode: "audio",
    intent: "fromStart",
    throughputMbpsBySource: throughput,
    now,
  });
  expect(audioMode.status).toBe("selected");
  expect(audioMode.selected?.candidate.mediaSourceId).toBe("ms-a-82");
  expect(audioMode.selected?.bandwidthStatus).toBe("risk");

  // 7. Ask mode flags shouldPromptCompare when >1 eligible candidate and no explicit selection
  const askMode = evaluateVersionDecision(candidates, {
    mode: "ask",
    intent: "fromStart",
    throughputMbpsBySource: throughput,
    now,
  });
  expect(askMode.status).toBe("selected");
  expect(askMode.shouldPromptCompare).toBe(true);
});

test("missing or stale throughput yields unknown bandwidth status and never blocks playback", () => {
  const now = 1_700_000_000_000;
  const candidates = buildCandidatesFromItem(HOME_SOURCE, buildThreeVersionMovieItem());

  const missingThroughput = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    now,
  });
  expect(missingThroughput.status).toBe("selected");
  expect(missingThroughput.selected?.bandwidthStatus).toBe("unknown");

  const staleThroughput = evaluateVersionDecision(candidates, {
    mode: "balanced",
    intent: "fromStart",
    throughputMbpsBySource: {
      [HOME_SOURCE.sourceId]: {
        mbps: 10,
        sampledAt: now - DEFAULT_THROUGHPUT_MAX_AGE_MS - 5_000,
      },
    },
    now,
  });
  expect(staleThroughput.status).toBe("selected");
  expect(staleThroughput.selected?.bandwidthStatus).toBe("unknown");
});

test("Dolby Vision profile is never inferred from HEVC codec tag alone", () => {
  const item: MediaItem = {
    Id: "mv-hevc",
    Name: "HEVC Movie",
    Type: "Movie",
    MediaSources: [
      {
        Id: "ms-hevc-only",
        Name: "4K HEVC",
        Container: "mkv",
        Bitrate: 30_000_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "hevc",
            Width: 3840,
            Height: 2160,
            VideoRange: "HDR10",
            DisplayTitle: "4K HEVC HDR10",
          },
        ],
      },
      {
        Id: "ms-dv-explicit",
        Name: "4K DV Profile 8",
        Container: "mkv",
        Bitrate: 30_000_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "hevc",
            Width: 3840,
            Height: 2160,
            VideoRange: "DOVI",
            DisplayTitle: "4K Dolby Vision Profile 8",
          },
        ],
      },
    ],
  };

  const candidates = buildCandidatesFromItem(HOME_SOURCE, item);
  const hevcOnly = candidates.find((c) => c.mediaSourceId === "ms-hevc-only")!;
  const dvExplicit = candidates.find((c) => c.mediaSourceId === "ms-dv-explicit")!;
  expect(hevcOnly.video?.dolbyVisionProfile).toBe(undefined);
  expect(dvExplicit.video?.dolbyVisionProfile).toBe("Profile 8");
});

test("episode union merges by (season, episode), flags missingInScope, keeps specials and unnumbered distinct, and flags cross-server transitions", () => {
  const homeEpisodes: MediaItem[] = [
    {
      Id: "h-e06",
      Name: "Episode 6",
      Type: "Episode",
      ParentIndexNumber: 1,
      IndexNumber: 6,
      UserData: { PlaybackPositionTicks: 120 * 10_000_000 },
    },
    {
      Id: "h-sp1",
      Name: "OVA 1",
      Type: "Episode",
      ParentIndexNumber: 0,
      IndexNumber: 1,
    },
    {
      Id: "h-unnum",
      Name: "Bonus Clip A",
      Type: "Episode",
    },
  ];

  const remoteEpisodes: MediaItem[] = [
    {
      Id: "r-e06",
      Name: "Episode 6",
      Type: "Episode",
      ParentIndexNumber: 1,
      IndexNumber: 6,
      UserData: { PlaybackPositionTicks: 600 * 10_000_000 },
    },
    {
      Id: "r-e07",
      Name: "Episode 7",
      Type: "Episode",
      ParentIndexNumber: 1,
      IndexNumber: 7,
    },
    {
      Id: "r-unnum",
      Name: "Bonus Clip B",
      Type: "Episode",
    },
  ];

  const scopedToHome = mergeSeriesEpisodesUnion(
    [
      { source: HOME_SOURCE, episodes: homeEpisodes },
      { source: REMOTE_SOURCE, episodes: remoteEpisodes },
    ],
    { mode: "server", sourceId: HOME_SOURCE.sourceId, userId: HOME_SOURCE.userId },
  );

  const ep6 = scopedToHome.find((e) => e.season === 1 && e.episode === 6)!;
  expect(ep6.candidatesBySource.length).toBe(2);
  expect(ep6.missingInScope).toBe(false);
  expect(
    ep6.candidatesBySource.find((c) => c.source.sourceId === HOME_SOURCE.sourceId)?.item.UserData
      ?.PlaybackPositionTicks,
  ).toBe(120 * 10_000_000);
  expect(
    ep6.candidatesBySource.find((c) => c.source.sourceId === REMOTE_SOURCE.sourceId)?.item.UserData
      ?.PlaybackPositionTicks,
  ).toBe(600 * 10_000_000);

  const ep7 = scopedToHome.find((e) => e.season === 1 && e.episode === 7)!;
  expect(ep7.candidatesBySource.length).toBe(1);
  expect(ep7.missingInScope).toBe(true);

  const sp1 = scopedToHome.find((e) => e.isSpecial)!;
  expect(sp1.season).toBe(0);
  expect(sp1.episode).toBe(1);
  expect(sp1.missingInScope).toBe(false);

  const unnumbered = scopedToHome.filter((e) => e.season === null || e.episode === null);
  expect(unnumbered.length).toBe(2);
  expect(unnumbered[0]!.isSpecial).toBe(false);
  expect(unnumbered[1]!.isSpecial).toBe(false);
  expect(unnumbered[0]!.key).not.toBe(unnumbered[1]!.key);

  // Cross-server transition detection
  expect(isCrossServerEpisodeTransition(HOME_SOURCE, HOME_SOURCE)).toBe(false);
  expect(isCrossServerEpisodeTransition(HOME_SOURCE, REMOTE_SOURCE)).toBe(true);
  expect(
    isCrossServerEpisodeTransition(HOME_SOURCE, { ...HOME_SOURCE, userId: "u-other" }),
  ).toBe(true);
});
