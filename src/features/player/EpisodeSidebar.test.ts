import { expect, test } from "nsh/test";
import { saveMediaServer } from "../../lib/config";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import { deleteMediaServer } from "../../lib/emby/store";
import { resetAccountGenerations } from "../../lib/emby/sourceSession";
import { resetRouteRuntimeState } from "../../lib/mediabrowser/routes";
import { detailEpisodes, detailSource } from "../media/store";
import { groupEpisodesBySeason } from "./EpisodeSidebar";
import { routePlayerKeyEvent } from "./keyRouting";
import {
  playerActivePopover,
  playerCurrentItem,
  playerNextEpisode,
  playerSeriesEpisodes,
  playerSeriesEpisodesLoading,
  playEpisodeFromList,
  resetPlaybackStoreDepsForTest,
  setActivePlayerPopover,
  setPlaybackStoreDepsForTest,
  startPlaybackSession,
  stopPlaybackSession,
} from "./store";

test("groupEpisodesBySeason sorts regular seasons ascending and places Specials (0) last", () => {
  const grouped = groupEpisodesBySeason([
    { Id: "sp-2", Name: "OVA 2", Type: "Episode", ParentIndexNumber: 0, IndexNumber: 2 },
    { Id: "s2-2", Name: "S2E2", Type: "Episode", ParentIndexNumber: 2, IndexNumber: 2 },
    { Id: "s1-2", Name: "S1E2", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 2 },
    { Id: "sp-1", Name: "OVA 1", Type: "Episode", ParentIndexNumber: 0, IndexNumber: 1 },
    { Id: "s1-1", Name: "S1E1", Type: "Episode", ParentIndexNumber: 1, IndexNumber: 1 },
    { Id: "s2-1", Name: "S2E1", Type: "Episode", ParentIndexNumber: 2, IndexNumber: 1 },
  ]);

  expect(grouped.seasons).toEqual([1, 2, 0]);
  expect(grouped.bySeason.get(1)?.map((e) => e.Id)).toEqual(["s1-1", "s1-2"]);
  expect(grouped.bySeason.get(2)?.map((e) => e.Id)).toEqual(["s2-1", "s2-2"]);
  expect(grouped.bySeason.get(0)?.map((e) => e.Id)).toEqual(["sp-1", "sp-2"]);
});

test("episodes sidebar popover closes on Escape and blocks stray player shortcuts", () => {
  expect(
    routePlayerKeyEvent({ key: "Escape" }, { activePopover: "episodes", scrubbing: false, hasNextCountdown: false }),
  ).toEqual({ kind: "close-popover" });
  expect(
    routePlayerKeyEvent({ key: " " }, { activePopover: "episodes", scrubbing: false, hasNextCountdown: false }),
  ).toEqual({ kind: "pass-to-popover" });
});

test("playerSeriesEpisodes loads once per series, switches via playEpisodeFromList, and resets on stop", async () => {
  const srvId = `test-ep-sidebar-${crypto.randomUUID()}`;
  const credId = crypto.randomUUID();
  resetRouteRuntimeState();
  resetAccountGenerations();
  detailEpisodes.set([]);
  detailSource.set(null);

  let fetchEpisodesCalls = 0;
  const startedTicks: Array<{ id: string; startTimeTicks?: number }> = [];

  const ep1 = {
    Id: "ep-1",
    Name: "第一话",
    Type: "Episode",
    SeriesId: "series-1",
    SeriesName: "测试番剧",
    ParentIndexNumber: 1,
    IndexNumber: 1,
    RunTimeTicks: 14_400_000_000,
    UserData: { Played: true, PlaybackPositionTicks: 0 },
  };
  const ep2 = {
    Id: "ep-2",
    Name: "第二话",
    Type: "Episode",
    SeriesId: "series-1",
    SeriesName: "测试番剧",
    ParentIndexNumber: 1,
    IndexNumber: 2,
    RunTimeTicks: 14_400_000_000,
    UserData: { Played: false, PlaybackPositionTicks: 3_000_000_000, PlayedPercentage: 21 },
  };
  const ep3 = {
    Id: "ep-3",
    Name: "第三话",
    Type: "Episode",
    SeriesId: "series-1",
    SeriesName: "测试番剧",
    ParentIndexNumber: 1,
    IndexNumber: 3,
    RunTimeTicks: 14_400_000_000,
    UserData: { Played: false, PlaybackPositionTicks: 0 },
  };

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-ep" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-ep",
        kind: "emby",
        name: "Ep Server",
        url: "https://ep.example.com",
        userId: "u-ep",
        username: "epuser",
        credentialId: credId,
      }),
    ).toBe(true);

    setPlaybackStoreDepsForTest({
      fetchPlaybackInfo: async (_session, itemId, opts) => {
        startedTicks.push({ id: itemId, startTimeTicks: opts?.startTimeTicks });
        return {
          PlaySessionId: `ps-${itemId}`,
          MediaSources: [{ Id: `ms-${itemId}` }],
        };
      },
      fetchSkipSegments: async () => [],
      fetchSeriesEpisodes: async () => {
        fetchEpisodesCalls += 1;
        return [ep3, ep1, ep2];
      },
      createPlaybackReporter: () => ({
        start: async () => {},
        reportEvent: async () => {},
        dispose: () => {},
        stop: async () => {},
      }),
    });

    await startPlaybackSession(ep1, {
      fromStart: true,
      targetSource: {
        sourceId: srvId,
        sourceName: "Ep Server",
        serverKind: "emby",
        userId: "u-ep",
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchEpisodesCalls).toBe(1);
    expect(playerSeriesEpisodesLoading()).toBe(false);
    expect(playerSeriesEpisodes().map((e) => e.Id)).toEqual(["ep-1", "ep-2", "ep-3"]);
    expect(playerNextEpisode()?.Id).toBe("ep-2");

    // Clicking the currently playing episode closes sidebar without restarting playback.
    setActivePlayerPopover("episodes");
    await playEpisodeFromList(ep1);
    expect(playerActivePopover()).toBeNull();
    expect(startedTicks).toHaveLength(1);

    // Clicking a partially watched episode closes sidebar, resumes from saved progress, and reuses cached episode list.
    setActivePlayerPopover("episodes");
    await playEpisodeFromList(ep2);
    expect(playerActivePopover()).toBeNull();
    expect(playerCurrentItem()?.Id).toBe("ep-2");
    expect(playerNextEpisode()?.Id).toBe("ep-3");
    expect(fetchEpisodesCalls).toBe(1);
    expect(startedTicks[1]).toEqual({ id: "ep-2", startTimeTicks: 3_000_000_000 });

    // Clicking an unwatched episode starts from 0.
    await playEpisodeFromList(ep3);
    expect(playerCurrentItem()?.Id).toBe("ep-3");
    expect(playerNextEpisode()).toBeNull();
    expect(startedTicks[2]).toEqual({ id: "ep-3", startTimeTicks: 0 });

    await stopPlaybackSession();
    expect(playerSeriesEpisodes()).toEqual([]);
    expect(playerSeriesEpisodesLoading()).toBe(false);
  } finally {
    await stopPlaybackSession();
    resetPlaybackStoreDepsForTest();
    deleteCredential(credId);
    deleteMediaServer(srvId);
    resetRouteRuntimeState();
    resetAccountGenerations();
  }
});
