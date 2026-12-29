import { expect, test } from "nsh/test";
import type { MediaItem } from "../../lib/mediabrowser/media";
import type { SourceIdentity } from "../../sources/catalog";
import {
  hydratePlaybackPreferences,
  playbackVersionMode,
} from "../player/preferences";
import {
  buildCandidatesFromItem,
  evaluateVersionDecision,
} from "./versionDecision";
import {
  getLastPlayedItemVersion,
  getPinnedWorkVersion,
  hydrateVersionSelections,
  purgeVersionSelectionsForAccount,
  recordLastPlayedItemVersion,
  resetVersionSelections,
  setPinnedWorkVersion,
  snapshotVersionSelections,
} from "./versionPreferences";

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

const HOME_ITEM: MediaItem = {
  Id: "item-home-dune",
  Name: "Dune",
  Type: "Movie",
  ProviderIds: { Tmdb: "438631" },
  MediaSources: [
    {
      Id: "ms-home-4k",
      Name: "Home 4K HDR10",
      Container: "mkv",
      Bitrate: 32_000_000,
      MediaStreams: [
        { Index: 0, Type: "Video", Codec: "hevc", Width: 3840, Height: 2160, VideoRange: "HDR10" },
        { Index: 1, Type: "Audio", Codec: "eac3", Language: "eng", Channels: 6, IsDefault: true },
      ],
    },
  ],
};

const REMOTE_ITEM: MediaItem = {
  Id: "item-remote-dune",
  Name: "Dune",
  Type: "Movie",
  ProviderIds: { Tmdb: "438631" },
  MediaSources: [
    {
      Id: "ms-remote-zh",
      Name: "Remote 1080p Mandarin",
      Container: "mp4",
      Bitrate: 8_000_000,
      MediaStreams: [
        { Index: 0, Type: "Video", Codec: "h264", Width: 1920, Height: 1080, VideoRange: "SDR" },
        { Index: 1, Type: "Audio", Codec: "aac", Language: "zh", Channels: 2, IsDefault: true },
      ],
    },
  ],
};

test("pinned Home 4K vs temporary Remote Mandarin last-played: resume picks last-played, fromStart picks pinned", () => {
  resetVersionSelections();
  playbackVersionMode.set("balanced");

  try {
    const strongKey = "tmdb:movie:438631";
    const pinnedOk = setPinnedWorkVersion(strongKey, {
      sourceId: HOME_SOURCE.sourceId,
      userId: HOME_SOURCE.userId,
      serverKind: HOME_SOURCE.serverKind,
      itemId: HOME_ITEM.Id,
      mediaSourceId: "ms-home-4k",
    });
    expect(pinnedOk).toBe(true);

    const recordedOk = recordLastPlayedItemVersion({
      sourceId: REMOTE_SOURCE.sourceId,
      userId: REMOTE_SOURCE.userId,
      itemId: REMOTE_ITEM.Id,
      mediaSourceId: "ms-remote-zh",
      audioIndex: 1,
      subtitleIndex: "off",
    });
    expect(recordedOk).toBe(true);

    // Recording last-played must never overwrite pinnedWorkVersions or global playbackVersionMode
    expect(getPinnedWorkVersion(strongKey)?.mediaSourceId).toBe("ms-home-4k");
    expect(playbackVersionMode()).toBe("balanced");

    const candidates = [
      ...buildCandidatesFromItem(HOME_SOURCE, HOME_ITEM),
      ...buildCandidatesFromItem(REMOTE_SOURCE, REMOTE_ITEM),
    ];

    const pinnedRef = getPinnedWorkVersion(strongKey);
    const lastPlayedRef = getLastPlayedItemVersion({
      sourceId: REMOTE_SOURCE.sourceId,
      userId: REMOTE_SOURCE.userId,
      itemId: REMOTE_ITEM.Id,
    });

    const resumeDecision = evaluateVersionDecision(candidates, {
      mode: playbackVersionMode(),
      intent: "resume",
      pinnedRef,
      lastPlayedRef,
    });
    expect(resumeDecision.status).toBe("selected");
    expect(resumeDecision.selected?.candidate.mediaSourceId).toBe("ms-remote-zh");
    expect(resumeDecision.selectionOrigin).toBe("resume-last-played");

    const fromStartDecision = evaluateVersionDecision(candidates, {
      mode: playbackVersionMode(),
      intent: "fromStart",
      pinnedRef,
      lastPlayedRef,
    });
    expect(fromStartDecision.status).toBe("selected");
    expect(fromStartDecision.selected?.candidate.mediaSourceId).toBe("ms-home-4k");
    expect(fromStartDecision.selectionOrigin).toBe("pinned");
  } finally {
    resetVersionSelections();
  }
});

test("setPinnedWorkVersion rejects weak merge keys (title-only or missing episode numbers)", () => {
  resetVersionSelections();

  try {
    expect(
      setPinnedWorkVersion("title:movie:dune:2021", {
        sourceId: HOME_SOURCE.sourceId,
        userId: HOME_SOURCE.userId,
        serverKind: HOME_SOURCE.serverKind,
        itemId: HOME_ITEM.Id,
        mediaSourceId: "ms-home-4k",
      }),
    ).toBe(false);
    expect(getPinnedWorkVersion("title:movie:dune:2021")).toBe(null);

    const weakEpisodeKey = "tmdb:episode:100:s1eu:item:srv-home:u-home:ep1";
    expect(
      setPinnedWorkVersion(weakEpisodeKey, {
        sourceId: HOME_SOURCE.sourceId,
        userId: HOME_SOURCE.userId,
        serverKind: HOME_SOURCE.serverKind,
        itemId: "ep1",
        mediaSourceId: "ms-1",
      }),
    ).toBe(false);
    expect(getPinnedWorkVersion(weakEpisodeKey)).toBe(null);
  } finally {
    resetVersionSelections();
  }
});

test("purgeVersionSelectionsForAccount cascades cleanup for removed account while leaving other accounts untouched", () => {
  resetVersionSelections();

  try {
    expect(
      setPinnedWorkVersion("tmdb:movie:438631", {
        sourceId: HOME_SOURCE.sourceId,
        userId: HOME_SOURCE.userId,
        serverKind: HOME_SOURCE.serverKind,
        itemId: HOME_ITEM.Id,
        mediaSourceId: "ms-home-4k",
      }),
    ).toBe(true);
    expect(
      setPinnedWorkVersion("tmdb:movie:999", {
        sourceId: REMOTE_SOURCE.sourceId,
        userId: REMOTE_SOURCE.userId,
        serverKind: REMOTE_SOURCE.serverKind,
        itemId: "item-remote-other",
        mediaSourceId: "ms-remote-other",
      }),
    ).toBe(true);

    expect(
      recordLastPlayedItemVersion({
        sourceId: HOME_SOURCE.sourceId,
        userId: HOME_SOURCE.userId,
        itemId: HOME_ITEM.Id,
        mediaSourceId: "ms-home-4k",
      }),
    ).toBe(true);
    expect(
      recordLastPlayedItemVersion({
        sourceId: HOME_SOURCE.sourceId,
        userId: "u-home-2",
        itemId: HOME_ITEM.Id,
        mediaSourceId: "ms-home-4k",
      }),
    ).toBe(true);
    expect(
      recordLastPlayedItemVersion({
        sourceId: REMOTE_SOURCE.sourceId,
        userId: REMOTE_SOURCE.userId,
        itemId: REMOTE_ITEM.Id,
        mediaSourceId: "ms-remote-zh",
      }),
    ).toBe(true);

    const purged = purgeVersionSelectionsForAccount(HOME_SOURCE.sourceId, HOME_SOURCE.userId);
    expect(purged).toEqual({ removedPinned: 1, removedLastPlayed: 1 });

    expect(getPinnedWorkVersion("tmdb:movie:438631")).toBe(null);
    expect(getPinnedWorkVersion("tmdb:movie:999")?.mediaSourceId).toBe("ms-remote-other");
    expect(
      getLastPlayedItemVersion({
        sourceId: HOME_SOURCE.sourceId,
        userId: HOME_SOURCE.userId,
        itemId: HOME_ITEM.Id,
      }),
    ).toBe(null);
    expect(
      getLastPlayedItemVersion({
        sourceId: HOME_SOURCE.sourceId,
        userId: "u-home-2",
        itemId: HOME_ITEM.Id,
      })?.mediaSourceId,
    ).toBe("ms-home-4k");
    expect(
      getLastPlayedItemVersion({
        sourceId: REMOTE_SOURCE.sourceId,
        userId: REMOTE_SOURCE.userId,
        itemId: REMOTE_ITEM.Id,
      })?.mediaSourceId,
    ).toBe("ms-remote-zh");

    // Round-trip snapshot & hydrate drops any weak keys if injected externally
    const snap = snapshotVersionSelections();
    hydrateVersionSelections({
      ...snap,
      pinnedWorkVersions: {
        ...snap.pinnedWorkVersions,
        "title:movie:weak:2020": {
          sourceId: REMOTE_SOURCE.sourceId,
          userId: REMOTE_SOURCE.userId,
          serverKind: REMOTE_SOURCE.serverKind,
          itemId: "weak-id",
          mediaSourceId: "ms-weak",
          updatedAt: Date.now(),
        },
      },
    });
    expect(getPinnedWorkVersion("title:movie:weak:2020")).toBe(null);
    expect(getPinnedWorkVersion("tmdb:movie:999")?.mediaSourceId).toBe("ms-remote-other");

    // Old config missing defaultVersionMode defaults to "balanced"
    playbackVersionMode.set("quality");
    hydratePlaybackPreferences({
      autoPlayNext: true,
      skipIntroEnabled: true,
      autoSkipIntro: false,
      autoPlayCountdownSeconds: 10,
    });
    expect(playbackVersionMode()).toBe("balanced");
  } finally {
    resetVersionSelections();
  }
});
