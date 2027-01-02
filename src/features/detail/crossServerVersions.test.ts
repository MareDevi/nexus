import { expect, test } from "nsh/test";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { SourceIdentity } from "../../sources/catalog";
import { evaluateVersionDecision } from "./versionDecision";
import {
  collectCrossServerCandidates,
  matchPeerEpisode,
  resolveSelectedPlaybackTarget,
  type DetailPeerEntry,
} from "./crossServerVersions";

const sourceA: SourceIdentity = {
  sourceId: "srv-a",
  sourceName: "MisakaF",
  serverKind: "emby",
  userId: "u-a",
};

const sourceB: SourceIdentity = {
  sourceId: "srv-b",
  sourceName: "BackupJF",
  serverKind: "jellyfin",
  userId: "u-b",
};

function makeMediaItem(
  id: string,
  name: string,
  bitrate: number,
  height: number,
  extra?: Partial<EmbyMediaItem>,
): EmbyMediaItem {
  return {
    Id: id,
    Name: name,
    Type: "Movie",
    MediaSources: [
      {
        Id: `ms-${id}`,
        Name: `${name} ${height}p`,
        Container: "mkv",
        Bitrate: bitrate,
        MediaStreams: [
          {
            Index: 0,
            Type: "Video",
            Codec: "hevc",
            Width: height === 2160 ? 3840 : 1920,
            Height: height,
            VideoRange: height === 2160 ? "HDR10" : "SDR",
          },
          {
            Index: 1,
            Type: "Audio",
            Codec: "aac",
            Channels: 2,
            Language: "jpn",
            IsDefault: true,
          },
        ],
      },
    ],
    ...extra,
  };
}

test("collectCrossServerCandidates merges movie versions from primary and peer servers", () => {
  const movieA = makeMediaItem("m-a", "Dune", 12_000_000, 1080);
  const movieB = makeMediaItem("m-b", "Dune", 42_000_000, 2160);
  const peers: DetailPeerEntry[] = [{ source: sourceB, item: movieB, episodes: [] }];

  const result = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: movieA,
    activeEpisode: null,
    peers,
  });

  expect(result.candidates.length).toBe(2);
  expect(result.hasMultipleServers).toBe(true);
  expect(result.candidates.map((c) => c.source.sourceName)).toEqual(["MisakaF", "BackupJF"]);

  // Selecting the peer candidate resolves back to Server B's item and SourceIdentity
  const peerCand = result.candidates.find((c) => c.source.sourceId === "srv-b")!;
  const target = result.targetByKey.get(peerCand.key);
  expect(target?.source.sourceId).toBe("srv-b");
  expect(target?.item.Id).toBe("m-b");
  expect(target?.mediaSource.Id).toBe("ms-m-b");

  // Decision engine in quality mode prefers Server B's 2160p HDR10 over Server A's 1080p SDR
  const decision = evaluateVersionDecision(result.candidates, {
    mode: "quality",
    intent: "fromStart",
    sourceOrder: ["srv-a", "srv-b"],
  });
  expect(decision.selected?.candidate.source.sourceId).toBe("srv-b");
  expect(decision.selected?.candidate.itemId).toBe("m-b");
});

test("matchPeerEpisode matches by season and episode number and rejects conflicting provider IDs", () => {
  const primaryEp = makeMediaItem("ep-a2", "Ep 2", 2_800_000, 1080, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    ProviderIds: { Tvdb: "1002" },
  });
  const peerEp1 = makeMediaItem("ep-b1", "Ep 1", 3_000_000, 1080, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 1,
  });
  const peerEp2 = makeMediaItem("ep-b2", "Ep 2", 8_000_000, 2160, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    ProviderIds: { Tvdb: "1002" },
  });
  const conflictingEp2 = makeMediaItem("ep-c2", "Ep 2", 8_000_000, 2160, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    ProviderIds: { Tvdb: "9999" },
  });

  expect(matchPeerEpisode(primaryEp, [peerEp1, peerEp2])?.Id).toBe("ep-b2");
  expect(matchPeerEpisode(primaryEp, [peerEp1, conflictingEp2])).toBeNull();
  expect(matchPeerEpisode(primaryEp, [peerEp1])).toBeNull();
});

test("collectCrossServerCandidates merges matching episode versions across servers and skips peers missing that episode", () => {
  const seriesA: EmbyMediaItem = { Id: "s-a", Name: "Show", Type: "Series" };
  const seriesB: EmbyMediaItem = { Id: "s-b", Name: "Show", Type: "Series" };
  const epA2 = makeMediaItem("ep-a2", "Episode 2", 2_800_000, 1080, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
  });
  const epB2 = makeMediaItem("ep-b2", "Episode 2", 6_500_000, 2160, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
  });

  const withMatch = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: seriesA,
    activeEpisode: epA2,
    peers: [{ source: sourceB, item: seriesB, episodes: [epB2] }],
  });
  expect(withMatch.candidates.length).toBe(2);
  expect(withMatch.hasMultipleServers).toBe(true);
  expect(withMatch.candidates.map((c) => `${c.source.sourceId}:${c.itemId}`)).toEqual([
    "srv-a:ep-a2",
    "srv-b:ep-b2",
  ]);

  const withoutMatch = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: seriesA,
    activeEpisode: epA2,
    peers: [{ source: sourceB, item: seriesB, episodes: [] }],
  });
  expect(withoutMatch.candidates.length).toBe(1);
  expect(withoutMatch.hasMultipleServers).toBe(false);
});

test("resolveSelectedPlaybackTarget keeps resume ticks on the selected version rather than the primary server", () => {
  const movieA = makeMediaItem("m-a", "Dune", 12_000_000, 1080, {
    UserData: { PlaybackPositionTicks: 60 * 10_000_000 },
  });
  const movieB = makeMediaItem("m-b", "Dune", 42_000_000, 2160, {
    UserData: { PlaybackPositionTicks: 600 * 10_000_000 },
  });
  const result = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: movieA,
    activeEpisode: null,
    peers: [{ source: sourceB, item: movieB, episodes: [] }],
  });
  const decision = evaluateVersionDecision(result.candidates, {
    mode: "quality",
    intent: "resume",
    sourceOrder: ["srv-a", "srv-b"],
  });
  expect(decision.selected?.candidate.source.sourceId).toBe("srv-b");
  const playback = resolveSelectedPlaybackTarget(result, decision, movieA);
  expect(playback.source?.sourceId).toBe("srv-b");
  expect(playback.item?.Id).toBe("m-b");
  expect(playback.resumeTicks).toBe(600 * 10_000_000);
});

test("collectCrossServerCandidates surfaces peer-only episodes and keeps primary candidates from the union", () => {
  const seriesA: EmbyMediaItem = { Id: "s-a", Name: "Show", Type: "Series" };
  const seriesB: EmbyMediaItem = { Id: "s-b", Name: "Show", Type: "Series" };
  const epA2 = makeMediaItem("ep-a2", "Episode 2", 2_800_000, 1080, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 2,
  });
  const epB7 = makeMediaItem("ep-b7", "Episode 7", 6_500_000, 2160, {
    Type: "Episode",
    ParentIndexNumber: 1,
    IndexNumber: 7,
  });
  const peers: DetailPeerEntry[] = [
    { source: sourceB, item: seriesB, episodes: [epB7] },
  ];

  // Peer-only episode selected: primary server has no matching episode and must not be submitted as the item
  const peerOnly = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: seriesA,
    activeEpisode: epB7,
    activeEpisodeSource: sourceB,
    primaryEpisodes: [epA2],
    peers,
  });
  expect(peerOnly.candidates.map((c) => c.source.sourceId)).toEqual(["srv-b"]);
  expect(peerOnly.targetByKey.get(peerOnly.candidates[0]!.key)?.item.Id).toBe("ep-b7");

  // Union targets keep both primary and peer candidates for the same episode
  const unionSelection = collectCrossServerCandidates({
    primarySource: sourceA,
    primaryItem: seriesA,
    activeEpisode: epA2,
    activeEpisodeTargets: [
      { source: sourceA, item: epA2 },
      { source: sourceB, item: epB7 },
    ],
    peers,
  });
  expect(unionSelection.candidates.map((c) => c.source.sourceId)).toEqual(["srv-a", "srv-b"]);
  expect(unionSelection.hasMultipleServers).toBe(true);
});
