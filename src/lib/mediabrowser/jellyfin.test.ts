import { expect, test } from "nsh/test";
import type { FetchLike } from "../http";
import {
  authenticateByName,
  fetchUserViews,
  parseDiscoveredServers,
  pingServer,
} from "./client";
import {
  buildImageUrl,
  fetchItemDetail,
  fetchLatestItems,
  fetchLibraryItems,
  fetchNextUpItems,
  fetchResumeItems,
  fetchSeriesEpisodes,
  fetchSimilarItems,
  hideItemFromResume,
  searchMediaItems,
  setItemFavorite,
  setItemPlayed,
  type MediaSessionAuth,
} from "./media";
import {
  buildDirectPlayUrl,
  buildExternalSubtitleUrl,
  createPlaybackReporter,
  fetchPlaybackInfo,
  fetchSkipSegments,
  resolvePlaybackPlan,
  secondsToTicks,
} from "./playback";
import { snapshotKey } from "./snapshots";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const JF_SESSION: MediaSessionAuth = {
  kind: "jellyfin",
  url: "https://media.example.com/jellyfin/",
  userId: "jf-u1",
  token: "jf-tok-123",
  deviceId: "dev-jf",
  deviceName: "Arch-Desktop",
};

test("Jellyfin ping uses root /System/Info/Public without /emby prefix and rejects Emby ProductName", async () => {
  const seenUrls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    seenUrls.push(String(url));
    return jsonResponse({
      Id: "jf-srv-1",
      ServerName: "Home Jellyfin",
      Version: "10.10.3",
      ProductName: "Jellyfin Server",
    });
  };

  const res = await pingServer("https://media.example.com/jellyfin/", "jellyfin", fetcher);
  expect(seenUrls).toEqual(["https://media.example.com/jellyfin/System/Info/Public"]);
  expect(res.info.ServerName).toBe("Home Jellyfin");
  expect(res.info.ProductName).toBe("Jellyfin Server");

  const embyFetcher: FetchLike = async () =>
    jsonResponse({
      Id: "emby-srv-1",
      ServerName: "Home Emby",
      Version: "4.8.10",
      ProductName: "Emby Server",
    });

  await expect(
    pingServer("https://media.example.com/", "jellyfin", embyFetcher),
  ).rejects.toThrow();
});

test("Jellyfin login and views use Authorization MediaBrowser header without /emby prefix", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), headers });
    if (String(url).endsWith("/Users/AuthenticateByName")) {
      return jsonResponse({
        AccessToken: "jf-token",
        ServerId: "jf-srv-1",
        User: { Id: "jf-u1", Name: "alice" },
      });
    }
    return jsonResponse({ Items: [{ Id: "lib-1", Name: "Movies" }] });
  };

  const auth = await authenticateByName(
    "https://media.example.com/jellyfin",
    "alice",
    "secret",
    "dev-jf",
    "Arch-Desktop",
    fetcher,
    "jellyfin",
  );
  expect(auth.AccessToken).toBe("jf-token");
  expect(calls[0]?.url).toBe("https://media.example.com/jellyfin/Users/AuthenticateByName");
  expect(calls[0]?.headers.Authorization).toContain('MediaBrowser Client="Nexus"');
  expect(calls[0]?.headers["X-Emby-Authorization"]).toBeUndefined();

  const views = await fetchUserViews(
    "https://media.example.com/jellyfin",
    "jf-u1",
    "jf-token",
    "dev-jf",
    "Arch-Desktop",
    fetcher,
    "jellyfin",
  );
  expect(views).toHaveLength(1);
  expect(calls[1]?.url).toBe("https://media.example.com/jellyfin/Users/jf-u1/Views");
  expect(calls[1]?.headers.Authorization).toContain('Token="jf-token"');
  expect(calls[1]?.headers["X-Emby-Token"]).toBeUndefined();
});

test("Jellyfin media endpoints omit /emby prefix and hideItemFromResume does not rewrite played state", async () => {
  const requests: Array<{ method: string; url: string; auth?: string }> = [];
  const fetcher: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({
      method: init?.method ?? "GET",
      url: String(url),
      auth: headers.Authorization,
    });
    if (String(url).includes("/Items/Latest")) return jsonResponse([]);
    if (String(url).includes("/Users/jf-u1/Items/it-1")) {
      return jsonResponse({ Id: "it-1", Name: "Test", Type: "Movie" });
    }
    return jsonResponse({ Items: [], TotalRecordCount: 0 });
  };

  expect(buildImageUrl(JF_SESSION.url, "it-1", "Primary", "tag1", 480, "jellyfin")).toBe(
    "https://media.example.com/jellyfin/Items/it-1/Images/Primary?maxWidth=480&quality=90&tag=tag1",
  );

  await fetchResumeItems(JF_SESSION, 6, fetcher);
  await fetchLatestItems(JF_SESSION, 8, "lib-1", fetcher);
  await fetchNextUpItems(JF_SESSION, 6, fetcher);
  await fetchLibraryItems(JF_SESSION, { parentId: "lib-1" }, fetcher);
  await fetchItemDetail(JF_SESSION, "it-1", fetcher);
  await fetchSeriesEpisodes(JF_SESSION, "ser-1", fetcher);
  await fetchSimilarItems(JF_SESSION, "it-1", 6, fetcher);
  await searchMediaItems(JF_SESSION, "dune", 10, fetcher);
  await setItemFavorite(JF_SESSION, "it-1", true, fetcher);
  await setItemPlayed(JF_SESSION, "it-1", true, fetcher);

  for (const req of requests) {
    expect(req.url).not.toContain("/emby/");
    expect(req.url.startsWith("https://media.example.com/jellyfin/")).toBe(true);
    expect(req.auth).toContain('Token="jf-tok-123"');
  }

  const beforeHide = requests.length;
  await expect(hideItemFromResume(JF_SESSION, "it-1", fetcher)).rejects.toThrow();
  // Unsupported Jellyfin hide must never issue a PlayedItems write.
  expect(requests.length).toBe(beforeHide);
});

test("Emby hideItemFromResume reports 404/405 instead of silently marking the item unwatched", async () => {
  const embySession: MediaSessionAuth = {
    kind: "emby",
    url: "https://emby.example.com/",
    userId: "emby-u1",
    token: "emby-token",
    deviceId: "dev-emby",
    deviceName: "Arch-Desktop",
  };
  for (const status of [404, 405]) {
    const requests: Array<{ method: string; url: string }> = [];
    const fetcher: FetchLike = async (url, init) => {
      requests.push({ method: init?.method ?? "GET", url: String(url) });
      return new Response("", { status });
    };
    await expect(hideItemFromResume(embySession, "it-1", fetcher)).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.url).toContain("/emby/Users/emby-u1/Items/it-1/HideFromResume");
    expect(requests.some((req) => req.url.includes("PlayedItems"))).toBe(false);
  }
});

test("Jellyfin direct stream, DeliveryUrl subtitles, and /0/Stream fallback handle sub-path reverse proxies", () => {
  const streamUrl = buildDirectPlayUrl(JF_SESSION, "mv-1", "src-1", "ps-1");
  expect(streamUrl).toBe(
    "https://media.example.com/jellyfin/Videos/mv-1/stream?static=true&mediaSourceId=src-1&deviceId=dev-jf&api_key=jf-tok-123&playSessionId=ps-1",
  );

  // Relative DeliveryUrl without sub-path prefix
  const subFromDelivery = buildExternalSubtitleUrl(JF_SESSION, "mv-1", "src-1", {
    Index: 3,
    Type: "Subtitle",
    Codec: "ass",
    IsExternal: true,
    DeliveryUrl: "/Videos/mv-1/src-1/Subtitles/3/0/Stream.ass?api_key=jf-tok-123",
  });
  expect(subFromDelivery).toBe(
    "https://media.example.com/jellyfin/Videos/mv-1/src-1/Subtitles/3/0/Stream.ass?api_key=jf-tok-123",
  );

  // Relative DeliveryUrl that already includes /jellyfin sub-path must NOT duplicate /jellyfin
  const subWithSubpath = buildExternalSubtitleUrl(JF_SESSION, "mv-1", "src-1", {
    Index: 3,
    Type: "Subtitle",
    Codec: "ass",
    IsExternal: true,
    DeliveryUrl: "/jellyfin/Videos/mv-1/src-1/Subtitles/3/0/Stream.ass",
  });
  expect(subWithSubpath).toBe(
    "https://media.example.com/jellyfin/Videos/mv-1/src-1/Subtitles/3/0/Stream.ass?api_key=jf-tok-123",
  );

  // Cross-origin absolute DeliveryUrl must NOT leak api_key
  const crossOriginSub = buildExternalSubtitleUrl(JF_SESSION, "mv-1", "src-1", {
    Index: 5,
    Type: "Subtitle",
    Codec: "srt",
    IsExternal: true,
    DeliveryUrl: "https://cdn.other-host.example/subs/en.srt",
  });
  expect(crossOriginSub).toBe("https://cdn.other-host.example/subs/en.srt");

  // Protocol-relative DeliveryUrl must NOT join onto baseUrl or leak api_key cross-origin
  const protoRelativeSub = buildExternalSubtitleUrl(JF_SESSION, "mv-1", "src-1", {
    Index: 6,
    Type: "Subtitle",
    Codec: "ass",
    IsExternal: true,
    DeliveryUrl: "//cdn.other-host.example/subs/zh.ass",
  });
  expect(protoRelativeSub).toBe("https://cdn.other-host.example/subs/zh.ass");

  // Fallback when DeliveryUrl is absent
  const subFallback = buildExternalSubtitleUrl(JF_SESSION, "mv-1", "src-1", {
    Index: 4,
    Type: "Subtitle",
    Codec: "SRT",
    IsExternal: true,
  });
  expect(subFallback).toBe(
    "https://media.example.com/jellyfin/Videos/mv-1/src-1/Subtitles/4/0/Stream.srt?api_key=jf-tok-123",
  );

  const plan = resolvePlaybackPlan(
    JF_SESSION,
    {
      Id: "mv-1",
      Name: "Dune",
      Type: "Movie",
      MediaSources: [{ Id: "src-1", MediaStreams: [] }],
    },
    null,
  );
  expect(plan.headers.Authorization).toContain('Token="jf-tok-123"');
  expect(plan.headers["X-Emby-Token"]).toBeUndefined();
});

test("Jellyfin fetchSkipSegments uses native /MediaSegments/{id} and falls back to IntroTimestamps", async () => {
  const nativeCalls: string[] = [];
  const nativeFetcher: FetchLike = async (url) => {
    nativeCalls.push(String(url));
    return jsonResponse({
      Items: [
        { Type: "Intro", StartTicks: secondsToTicks(90), EndTicks: secondsToTicks(180) },
        { Type: "Outro", StartTicks: secondsToTicks(1320), EndTicks: secondsToTicks(1410) },
        { Type: "Recap", StartTicks: 0, EndTicks: secondsToTicks(30) },
      ],
    });
  };

  const nativeSegs = await fetchSkipSegments(JF_SESSION, "ep-1", nativeFetcher);
  expect(nativeCalls).toEqual(["https://media.example.com/jellyfin/MediaSegments/ep-1"]);
  expect(nativeSegs).toHaveLength(2);
  expect(nativeSegs[0]).toMatchObject({ kind: "intro", startSeconds: 90, endSeconds: 180 });
  expect(nativeSegs[1]).toMatchObject({ kind: "outro", startSeconds: 1320, endSeconds: 1410 });

  // Fallback to Intro Skipper plugin when /MediaSegments returns 404
  const fallbackCalls: string[] = [];
  const fallbackFetcher: FetchLike = async (url) => {
    fallbackCalls.push(String(url));
    if (String(url).includes("/MediaSegments/")) return new Response("", { status: 404 });
    return jsonResponse({ IntroStart: 60, IntroEnd: 145 });
  };
  const fallbackSegs = await fetchSkipSegments(JF_SESSION, "ep-2", fallbackFetcher);
  expect(fallbackCalls).toEqual([
    "https://media.example.com/jellyfin/MediaSegments/ep-2",
    "https://media.example.com/jellyfin/Episode/ep-2/IntroTimestamps",
  ]);
  expect(fallbackSegs).toHaveLength(1);
  expect(fallbackSegs[0]).toMatchObject({ kind: "intro", startSeconds: 60, endSeconds: 145 });
});

test("Jellyfin playback info & progress reporter hit root endpoints with Authorization header", async () => {
  const urls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    urls.push(String(url));
    return jsonResponse({ PlaySessionId: "jf-ps-1", MediaSources: [] });
  };

  await fetchPlaybackInfo(JF_SESSION, "mv-1", { mediaSourceId: "src-1" }, fetcher);
  const reporter = createPlaybackReporter(
    JF_SESSION,
    { itemId: "mv-1", mediaSourceId: "src-1", playSessionId: "jf-ps-1" },
    () => ({ positionSeconds: 42, paused: false, muted: false, volume: 100 }),
    { intervalMs: 60_000, fetcher },
  );
  await reporter.start();
  await reporter.reportEvent("Pause");
  await reporter.stop();

  expect(urls).toEqual([
    "https://media.example.com/jellyfin/Items/mv-1/PlaybackInfo?UserId=jf-u1&IsPlayback=true&AutoOpenLiveStream=true&MediaSourceId=src-1",
    "https://media.example.com/jellyfin/Sessions/Playing",
    "https://media.example.com/jellyfin/Sessions/Playing/Progress",
    "https://media.example.com/jellyfin/Sessions/Playing/Stopped",
  ]);
});

test("snapshotKey isolates caches by server kind", () => {
  const embyKey = snapshotKey({ id: "s1", userId: "u1", kind: "emby" }, "home");
  const jfKey = snapshotKey({ id: "s1", userId: "u1", kind: "jellyfin" }, "home");
  expect(embyKey).toBe("v2-emby-s1-u1-home");
  expect(jfKey).toBe("v2-jellyfin-s1-u1-home");
});

test("parseDiscoveredServers preserves Kind for mixed Emby and Jellyfin LAN discovery packets", () => {
  const raw = JSON.stringify([
    { Id: "srv-1", Name: "Living Room Emby", Address: "http://192.168.1.8:8096/", Kind: "emby" },
    { Id: "srv-1", Name: "Living Room Jellyfin", Address: "http://192.168.1.9:8096/", Kind: "jellyfin" },
    { Id: "srv-1", Name: "Duplicate Jellyfin", Address: "http://192.168.1.9:8096", Kind: "jellyfin" },
  ]);
  expect(parseDiscoveredServers(raw)).toEqual([
    { id: "srv-1", name: "Living Room Emby", address: "http://192.168.1.8:8096", kind: "emby" },
    { id: "srv-1", name: "Living Room Jellyfin", address: "http://192.168.1.9:8096", kind: "jellyfin" },
  ]);
});
