import { expect, test } from "nsh/test";
import type { FetchLike } from "../http";
import { getMediaBrowserFlavor } from "./flavors";
import type { MediaSessionAuth, MediaSource } from "./media";
import {
  PlaylistPermissionError,
  addTracksToPlaylist,
  buildTrackStreamUrl,
  createMusicPlaylist,
  extractAudioQuality,
  fetchAlbumTracks,
  fetchArtistDetail,
  fetchArtistTopTracks,
  fetchMusicAlbums,
  fetchMusicArtists,
  fetchMusicPlaylists,
  fetchMusicPlaylistsPage,
  fetchMusicTracks,
  fetchMusicViews,
  fetchPlaylistTracks,
  fetchTrackLyrics,
  isMusicLibraryView,
  parseLrcLyrics,
  parseSrtLyrics,
  removeTracksFromPlaylist,
  reportMusicPlaybackProgress,
  reportMusicPlaybackStart,
  reportMusicPlaybackStopped,
  searchMusic,
  sortAlbumTracks,
  type MusicPlaylist,
  type MusicTrack,
} from "./music";
import { secondsToTicks } from "./playback";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function makeTrack(overrides: Partial<MusicTrack> & { Id: string; Name: string }): MusicTrack {
  return { Type: "Audio", ...overrides } as MusicTrack;
}

const EMBY_SESSION: MediaSessionAuth = {
  kind: "emby",
  url: "https://media.example.com/",
  userId: "emby-u1",
  token: "emby-token",
  deviceId: "dev-emby",
  deviceName: "Arch-Desktop",
};

const JF_SESSION: MediaSessionAuth = {
  kind: "jellyfin",
  url: "https://media.example.com/jellyfin/",
  userId: "jf-u1",
  token: "jf-token",
  deviceId: "dev-jf",
  deviceName: "Arch-Desktop",
};

const FLAVOR_CASES: Array<{
  session: MediaSessionAuth;
  origin: string;
  prefix: string;
  authHeader: "X-Emby-Token" | "Authorization";
}> = [
  {
    session: EMBY_SESSION,
    origin: "https://media.example.com",
    prefix: "/emby",
    authHeader: "X-Emby-Token",
  },
  {
    session: JF_SESSION,
    origin: "https://media.example.com/jellyfin",
    prefix: "",
    authHeader: "Authorization",
  },
];

async function expectPlaylistPermissionError(
  promise: Promise<unknown>,
  status: number,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof PlaylistPermissionError).toBe(true);
  if (caught instanceof PlaylistPermissionError) {
    expect(caught.status).toBe(status);
  }
}

test("audio direct play URLs and native lyrics capability match each flavor", () => {
  const embyFlavor = getMediaBrowserFlavor("emby");
  const jellyfinFlavor = getMediaBrowserFlavor("jellyfin");
  expect(embyFlavor.supportsNativeLyrics).toBe(false);
  expect(jellyfinFlavor.supportsNativeLyrics).toBe(true);

  expect(
    embyFlavor.buildAudioDirectPlayUrl("https://media.example.com", {
      itemId: "tr 1",
      deviceId: "dev-emby",
      token: "emby-token",
    }),
  ).toBe(
    "https://media.example.com/emby/Audio/tr%201/stream?Static=true&DeviceId=dev-emby&api_key=emby-token",
  );
  expect(
    embyFlavor.buildAudioDirectPlayUrl("https://media.example.com", {
      itemId: "tr-1",
      mediaSourceId: "src-1",
      deviceId: "dev-emby",
      token: "emby-token",
      playSessionId: "ps-1",
    }),
  ).toBe(
    "https://media.example.com/emby/Audio/tr-1/stream?Static=true&DeviceId=dev-emby&api_key=emby-token&MediaSourceId=src-1&PlaySessionId=ps-1",
  );

  expect(
    jellyfinFlavor.buildAudioDirectPlayUrl("https://media.example.com/jellyfin", {
      itemId: "tr 1",
      deviceId: "dev-jf",
      token: "jf-token",
    }),
  ).toBe(
    "https://media.example.com/jellyfin/Audio/tr%201/stream?static=true&deviceId=dev-jf&api_key=jf-token",
  );
  expect(
    jellyfinFlavor.buildAudioDirectPlayUrl("https://media.example.com/jellyfin", {
      itemId: "tr-1",
      mediaSourceId: "src-1",
      deviceId: "dev-jf",
      token: "jf-token",
      playSessionId: "ps-1",
    }),
  ).toBe(
    "https://media.example.com/jellyfin/Audio/tr-1/stream?static=true&deviceId=dev-jf&api_key=jf-token&mediaSourceId=src-1&playSessionId=ps-1",
  );

  const track = makeTrack({
    Id: "tr-1",
    Name: "Track",
    MediaSources: [{ Id: "src-1", MediaStreams: [] }],
  });
  expect(buildTrackStreamUrl(EMBY_SESSION, track, "ps-1")).toBe(
    "https://media.example.com/emby/Audio/tr-1/stream?Static=true&DeviceId=dev-emby&api_key=emby-token&MediaSourceId=src-1&PlaySessionId=ps-1",
  );
  expect(buildTrackStreamUrl(JF_SESSION, track, "ps-1")).toBe(
    "https://media.example.com/jellyfin/Audio/tr-1/stream?static=true&deviceId=dev-jf&api_key=jf-token&mediaSourceId=src-1&playSessionId=ps-1",
  );
});

test("isMusicLibraryView and fetchMusicViews filter music libraries for both flavors", async () => {
  expect(isMusicLibraryView({ Id: "v1", Name: "Music", CollectionType: "music" })).toBe(true);
  expect(isMusicLibraryView({ Id: "v2", Name: "Music", CollectionType: "Music" })).toBe(true);
  expect(isMusicLibraryView({ Id: "v3", Name: "Movies", CollectionType: "movies" })).toBe(false);
  expect(isMusicLibraryView({ Id: "v4", Name: "Mixed" })).toBe(false);

  for (const flavorCase of FLAVOR_CASES) {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher: FetchLike = async (url, init) => {
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return jsonResponse({
        Items: [
          { Id: "music-view", Name: "Music", CollectionType: "music" },
          { Id: "movie-view", Name: "Movies", CollectionType: "movies" },
        ],
      });
    };

    const views = await fetchMusicViews(flavorCase.session, fetcher);
    expect(views).toEqual([
      { Id: "music-view", Name: "Music", CollectionType: "music" },
    ]);
    expect(calls[0]?.url).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Users/${encodeURIComponent(flavorCase.session.userId)}/Views`,
    );
    expect(calls[0]?.headers[flavorCase.authHeader]).toContain(flavorCase.session.token);
  }
});

test("sortAlbumTracks orders multi-disc tracks stably without mutating input", () => {
  const tracks = [
    makeTrack({ Id: "b", Name: "Disc1 Track2", ParentIndexNumber: 1, IndexNumber: 2 }),
    makeTrack({ Id: "a", Name: "Disc1 Track1", ParentIndexNumber: 1, IndexNumber: 1 }),
    makeTrack({ Id: "c", Name: "Disc2 Track1", ParentIndexNumber: 2, IndexNumber: 1 }),
    makeTrack({ Id: "d", Name: "Disc1 Track3", ParentIndexNumber: 1, IndexNumber: 3 }),
    makeTrack({ Id: "e", Name: "Default Disc Track2", IndexNumber: 2 }),
    makeTrack({ Id: "f", Name: "No Index 1", ParentIndexNumber: 1 }),
    makeTrack({ Id: "g", Name: "No Index 2", ParentIndexNumber: 1 }),
  ];
  const snapshot = tracks.map((track) => track.Id);

  const sorted = sortAlbumTracks(tracks);
  expect(sorted.map((track) => track.Id)).toEqual(["a", "b", "e", "d", "f", "g", "c"]);
  expect(tracks.map((track) => track.Id)).toEqual(snapshot);

  const allMissing = [
    makeTrack({ Id: "x", Name: "X" }),
    makeTrack({ Id: "y", Name: "Y" }),
    makeTrack({ Id: "z", Name: "Z" }),
  ];
  expect(sortAlbumTracks(allMissing).map((track) => track.Id)).toEqual(["x", "y", "z"]);
});

test("fetchAlbumTracks queries Audio children and returns multi-disc tracks in order", async () => {
  for (const flavorCase of FLAVOR_CASES) {
    const seenUrls: string[] = [];
    const fetcher: FetchLike = async (url) => {
      seenUrls.push(String(url));
      return jsonResponse({
        Items: [
          { Id: "t2", Name: "Disc 2 Track 1", Type: "Audio", ParentIndexNumber: 2, IndexNumber: 1 },
          { Id: "t3", Name: "Disc 1 Track 2", Type: "Audio", ParentIndexNumber: 1, IndexNumber: 2 },
          { Id: "t1", Name: "Disc 1 Track 1", Type: "Audio", ParentIndexNumber: 1, IndexNumber: 1 },
        ],
      });
    };

    const tracks = await fetchAlbumTracks(flavorCase.session, "alb-1", fetcher);
    expect(tracks.map((track) => track.Id)).toEqual(["t1", "t3", "t2"]);
    const parsed = new URL(seenUrls[0]!);
    expect(parsed.origin + parsed.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Users/${flavorCase.session.userId}/Items`,
    );
    expect(parsed.searchParams.get("ParentId")).toBe("alb-1");
    expect(parsed.searchParams.get("Recursive")).toBe("true");
    expect(parsed.searchParams.get("IncludeItemTypes")).toBe("Audio");
  }
});

test("music albums, artists, tracks, and playlists use flavor-prefixed endpoints and filters", async () => {
  for (const flavorCase of FLAVOR_CASES) {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher: FetchLike = async (url, init) => {
      const requestUrl = String(url);
      calls.push({
        url: requestUrl,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const parsed = new URL(requestUrl);
      if (parsed.pathname.endsWith("/Artists/AlbumArtists")) {
        return jsonResponse({ Items: [{ Id: "art-1", Name: "Artist", Type: "MusicArtist" }] });
      }
      if (parsed.searchParams.get("IncludeItemTypes") === "MusicAlbum") {
        return jsonResponse({ Items: [{ Id: "alb-1", Name: "Album", Type: "MusicAlbum" }] });
      }
      if (parsed.searchParams.get("IncludeItemTypes") === "Playlist") {
        return jsonResponse({
          Items: [
            { Id: "pl-a", Name: "Audio List", Type: "Playlist", MediaType: "Audio" },
            { Id: "pl-v", Name: "Video List", Type: "Playlist", MediaType: "Video" },
            { Id: "pl-x", Name: "Unknown List", Type: "Playlist" },
          ],
        });
      }
      if (parsed.pathname.includes("/Items/art-1")) {
        return jsonResponse({ Id: "art-1", Name: "Artist", Type: "MusicArtist" });
      }
      return jsonResponse({ Items: [{ Id: "tr-1", Name: "Track", Type: "Audio" }] });
    };

    const albums = await fetchMusicAlbums(
      flavorCase.session,
      {
        parentId: "view-1",
        artistId: "art-1",
        favoritesOnly: true,
        searchTerm: "  blue  ",
        sortBy: "ProductionYear",
        limit: 12,
        startIndex: 3,
      },
      fetcher,
    );
    expect(albums.map((album) => album.Id)).toEqual(["alb-1"]);
    const albumUrl = new URL(calls[0]!.url);
    expect(albumUrl.origin + albumUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Users/${flavorCase.session.userId}/Items`,
    );
    expect(albumUrl.searchParams.get("IncludeItemTypes")).toBe("MusicAlbum");
    expect(albumUrl.searchParams.get("ParentId")).toBe("view-1");
    expect(albumUrl.searchParams.get("ArtistIds")).toBe("art-1");
    expect(albumUrl.searchParams.get("Filters")).toBe("IsFavorite");
    expect(albumUrl.searchParams.get("SearchTerm")).toBe("blue");
    expect(albumUrl.searchParams.get("SortBy")).toBe("ProductionYear");
    expect(albumUrl.searchParams.get("SortOrder")).toBe("Descending");
    expect(albumUrl.searchParams.get("Limit")).toBe("12");
    expect(albumUrl.searchParams.get("StartIndex")).toBe("3");
    expect(calls[0]!.headers[flavorCase.authHeader]).toContain(flavorCase.session.token);

    const artists = await fetchMusicArtists(
      flavorCase.session,
      { parentId: "view-1", searchTerm: "beat", limit: 5, startIndex: 1 },
      fetcher,
    );
    expect(artists.map((artist) => artist.Id)).toEqual(["art-1"]);
    const artistUrl = new URL(calls[1]!.url);
    expect(artistUrl.origin + artistUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Artists/AlbumArtists`,
    );
    expect(artistUrl.searchParams.get("UserId")).toBe(flavorCase.session.userId);
    expect(artistUrl.searchParams.get("ParentId")).toBe("view-1");
    expect(artistUrl.searchParams.get("SearchTerm")).toBe("beat");
    expect(artistUrl.searchParams.get("Limit")).toBe("5");
    expect(artistUrl.searchParams.get("StartIndex")).toBe("1");

    const artistDetail = await fetchArtistDetail(flavorCase.session, "art-1", fetcher);
    expect(artistDetail.Name).toBe("Artist");
    const detailUrl = new URL(calls[2]!.url);
    expect(detailUrl.origin + detailUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Users/${flavorCase.session.userId}/Items/art-1`,
    );

    const topTracks = await fetchArtistTopTracks(flavorCase.session, "art-1", 4, fetcher);
    expect(topTracks.map((track) => track.Id)).toEqual(["tr-1"]);
    const topUrl = new URL(calls[3]!.url);
    expect(topUrl.origin + topUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Users/${flavorCase.session.userId}/Items`,
    );
    expect(topUrl.searchParams.get("ArtistIds")).toBe("art-1");
    expect(topUrl.searchParams.get("IncludeItemTypes")).toBe("Audio");
    expect(topUrl.searchParams.get("SortBy")).toBe("PlayCount,SortName");
    expect(topUrl.searchParams.get("SortOrder")).toBe("Descending");
    expect(topUrl.searchParams.get("Limit")).toBe("4");

    const tracks = await fetchMusicTracks(
      flavorCase.session,
      {
        parentId: "alb-1",
        favoritesOnly: true,
        searchTerm: "song",
        limit: 9,
        startIndex: 2,
      },
      fetcher,
    );
    expect(tracks.map((track) => track.Id)).toEqual(["tr-1"]);
    const trackUrl = new URL(calls[4]!.url);
    expect(trackUrl.searchParams.get("IncludeItemTypes")).toBe("Audio");
    expect(trackUrl.searchParams.get("ParentId")).toBe("alb-1");
    expect(trackUrl.searchParams.get("Filters")).toBe("IsFavorite");
    expect(trackUrl.searchParams.get("SearchTerm")).toBe("song");
    expect(trackUrl.searchParams.get("Limit")).toBe("9");
    expect(trackUrl.searchParams.get("StartIndex")).toBe("2");

    const playlists = await fetchMusicPlaylists(
      flavorCase.session,
      { parentId: "view-1", limit: 20, startIndex: 0 },
      fetcher,
    );
    expect(playlists.map((playlist) => playlist.Id)).toEqual(["pl-a", "pl-x"]);
    const playlistUrl = new URL(calls[5]!.url);
    expect(playlistUrl.searchParams.get("IncludeItemTypes")).toBe("Playlist");
    expect(playlistUrl.searchParams.get("ParentId")).toBe("view-1");
  }
});

test("fetchMusicPlaylistsPage reports raw server count while filtering audio playlists", async () => {
  const starts: string[] = [];
  const fetcher: FetchLike = async (url) => {
    const parsed = new URL(String(url));
    const start = parsed.searchParams.get("StartIndex") ?? "0";
    starts.push(start);
    if (start === "0") {
      return jsonResponse({
        Items: [
          { Id: "pl-audio", Name: "Audio", Type: "Playlist", MediaType: "Audio" },
          { Id: "pl-video-1", Name: "Video 1", Type: "Playlist", MediaType: "Video" },
          { Id: "pl-video-2", Name: "Video 2", Type: "Playlist", MediaType: "Video" },
        ],
      });
    }
    return jsonResponse({
      Items: [{ Id: "pl-audio-2", Name: "Audio 2", Type: "Playlist", MediaType: "Audio" }],
    });
  };

  const first = await fetchMusicPlaylistsPage(JF_SESSION, { limit: 3, startIndex: 0 }, fetcher);
  expect(first.items.map((playlist) => playlist.Id)).toEqual(["pl-audio"]);
  expect(first.rawCount).toBe(3);

  const second = await fetchMusicPlaylistsPage(JF_SESSION, { limit: 3, startIndex: 3 }, fetcher);
  expect(second.items.map((playlist) => playlist.Id)).toEqual(["pl-audio-2"]);
  expect(second.rawCount).toBe(1);
  expect(starts).toEqual(["0", "3"]);
});

test("playlist CRUD preserves PlaylistItemId and uses flavor-prefixed endpoints", async () => {
  for (const flavorCase of FLAVOR_CASES) {
    const requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const fetcher: FetchLike = async (url, init) => {
      const requestUrl = String(url);
      requests.push({
        method: init?.method ?? "GET",
        url: requestUrl,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      if (init?.method === "GET") {
        return jsonResponse({
          Items: [
            { Id: "tr-1", Name: "Track 1", Type: "Audio", PlaylistItemId: "entry-1" },
            { Id: "tr-2", Name: "Track 2", Type: "Audio", PlaylistItemId: "entry-2" },
          ],
        });
      }
      if (init?.method === "POST" && new URL(requestUrl).pathname.endsWith("/Playlists")) {
        return jsonResponse({ Id: "pl-new" });
      }
      return new Response(null, { status: 204 });
    };

    const created = await createMusicPlaylist(
      flavorCase.session,
      "Road Trip",
      ["tr-1", "tr-2"],
      fetcher,
    );
    expect(created).toMatchObject({
      Id: "pl-new",
      Name: "Road Trip",
      Type: "Playlist",
      MediaType: "Audio",
    });
    const createUrl = new URL(requests[0]!.url);
    expect(requests[0]!.method).toBe("POST");
    expect(createUrl.origin + createUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Playlists`,
    );
    expect(createUrl.searchParams.get("Name")).toBe("Road Trip");
    expect(createUrl.searchParams.get("MediaType")).toBe("Audio");
    expect(createUrl.searchParams.get("UserId")).toBe(flavorCase.session.userId);
    expect(createUrl.searchParams.get("Ids")).toBe("tr-1,tr-2");

    expect(requests[0]!.headers["Content-Type"]).toBeUndefined();

    await addTracksToPlaylist(flavorCase.session, "pl-new", ["tr-3", "tr-4"], fetcher);
    const addUrl = new URL(requests[1]!.url);
    expect(requests[1]!.method).toBe("POST");
    expect(requests[1]!.headers["Content-Type"]).toBeUndefined();
    expect(addUrl.origin + addUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Playlists/pl-new/Items`,
    );
    expect(addUrl.searchParams.get("Ids")).toBe("tr-3,tr-4");
    expect(addUrl.searchParams.get("UserId")).toBe(flavorCase.session.userId);

    await removeTracksFromPlaylist(flavorCase.session, "pl-new", ["entry-1", "entry-2"], fetcher);
    const removeUrl = new URL(requests[2]!.url);
    expect(requests[2]!.method).toBe("DELETE");
    expect(requests[2]!.headers["Content-Type"]).toBeUndefined();
    expect(removeUrl.origin + removeUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Playlists/pl-new/Items`,
    );
    expect(removeUrl.searchParams.get("EntryIds")).toBe("entry-1,entry-2");

    const tracks = await fetchPlaylistTracks(flavorCase.session, "pl-new", fetcher);
    expect(tracks.map((track) => track.PlaylistItemId)).toEqual(["entry-1", "entry-2"]);
    const tracksUrl = new URL(requests[3]!.url);
    expect(tracksUrl.origin + tracksUrl.pathname).toBe(
      `${flavorCase.origin}${flavorCase.prefix}/Playlists/pl-new/Items`,
    );
    expect(tracksUrl.searchParams.get("UserId")).toBe(flavorCase.session.userId);
  }
});

test("playlist mutations translate 401, 403, and 405 into PlaylistPermissionError", async () => {
  const permissionFetcher = (status: number): FetchLike => async () => jsonResponse({}, status);

  await expectPlaylistPermissionError(
    createMusicPlaylist(EMBY_SESSION, "Denied", [], permissionFetcher(403)),
    403,
  );
  await expectPlaylistPermissionError(
    createMusicPlaylist(JF_SESSION, "Denied", ["tr-1"], permissionFetcher(401)),
    401,
  );
  await expectPlaylistPermissionError(
    addTracksToPlaylist(EMBY_SESSION, "pl-1", ["tr-1"], permissionFetcher(401)),
    401,
  );
  await expectPlaylistPermissionError(
    addTracksToPlaylist(JF_SESSION, "pl-1", ["tr-1"], permissionFetcher(405)),
    405,
  );
  await expectPlaylistPermissionError(
    removeTracksFromPlaylist(EMBY_SESSION, "pl-1", ["entry-1"], permissionFetcher(403)),
    403,
  );
  await expectPlaylistPermissionError(
    removeTracksFromPlaylist(JF_SESSION, "pl-1", ["entry-1"], permissionFetcher(405)),
    405,
  );

  const serverErrorFetcher: FetchLike = async () => jsonResponse({}, 500);
  let serverError: unknown;
  try {
    await addTracksToPlaylist(EMBY_SESSION, "pl-1", ["tr-1"], serverErrorFetcher);
  } catch (err) {
    serverError = err;
  }
  expect(serverError instanceof Error).toBe(true);
  expect(serverError instanceof PlaylistPermissionError).toBe(false);
});

test("searchMusic groups albums, artists, and tracks and skips blank queries", async () => {
  let calls = 0;
  const emptyFetcher: FetchLike = async () => {
    calls += 1;
    return jsonResponse({ Items: [] });
  };
  expect(await searchMusic(EMBY_SESSION, "   ", {}, emptyFetcher)).toEqual({
    albums: [],
    artists: [],
    tracks: [],
  });
  expect(calls).toBe(0);

  const seenUrls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    const requestUrl = String(url);
    seenUrls.push(requestUrl);
    const parsed = new URL(requestUrl);
    if (parsed.pathname.endsWith("/Artists/AlbumArtists")) {
      return jsonResponse({ Items: [{ Id: "art-1", Name: "Artist" }] });
    }
    if (parsed.searchParams.get("IncludeItemTypes") === "MusicAlbum") {
      return jsonResponse({ Items: [{ Id: "alb-1", Name: "Album" }] });
    }
    return jsonResponse({ Items: [{ Id: "tr-1", Name: "Track" }] });
  };

  const results = await searchMusic(
    JF_SESSION,
    "  beat  ",
    { parentId: "lib-1", limit: 5, startIndex: 2 },
    fetcher,
  );
  expect(results.albums.map((album) => album.Id)).toEqual(["alb-1"]);
  expect(results.artists.map((artist) => artist.Id)).toEqual(["art-1"]);
  expect(results.tracks.map((track) => track.Id)).toEqual(["tr-1"]);
  expect(seenUrls).toHaveLength(3);
  for (const seen of seenUrls) {
    const parsed = new URL(seen);
    expect(parsed.origin + parsed.pathname).not.toContain("/emby/");
    expect(parsed.searchParams.get("SearchTerm")).toBe("beat");
    expect(parsed.searchParams.get("ParentId")).toBe("lib-1");
    expect(parsed.searchParams.get("Limit")).toBe("5");
    expect(parsed.searchParams.get("StartIndex")).toBe("2");
  }
});

test("parseLrcLyrics handles multi-timestamps, metadata, and unsynced fallback", () => {
  const synced = parseLrcLyrics(
    [
      "[ti:Test Song]",
      "[ar:Artist]",
      "[00:12.34]Second line",
      "[00:05.5][00:20.123]Chorus",
      "[00:20.123]",
    ].join("\n"),
  );
  expect(synced.synced).toBe(true);
  expect(synced.source).toBe("lrc");
  expect(synced.lines).toEqual([
    { startSeconds: 5.5, text: "Chorus" },
    { startSeconds: 12.34, text: "Second line" },
    { startSeconds: 20.123, text: "Chorus" },
  ]);

  const unsynced = parseLrcLyrics("First line\n\nSecond line\n[by:Tester]");
  expect(unsynced.synced).toBe(false);
  expect(unsynced.source).toBe("lrc");
  expect(unsynced.lines).toEqual([
    { startSeconds: null, text: "First line" },
    { startSeconds: null, text: "Second line" },
  ]);

  expect(parseLrcLyrics("   \n\n")).toEqual({ synced: false, lines: [], source: "none" });
  expect(parseLrcLyrics("[ar:Only Metadata]")).toEqual({
    synced: false,
    lines: [],
    source: "none",
  });
});

test("fetchTrackLyrics uses Jellyfin native lyrics and converts ticks to seconds", async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return jsonResponse({
      Metadata: { IsSynced: true },
      Lyrics: [
        { Text: "Second", Start: secondsToTicks(10) },
        { Text: "First", Start: secondsToTicks(2.5) },
        { Text: "Untimed" },
      ],
    });
  };
  const track = makeTrack({ Id: "tr-1", Name: "Song" });

  const result = await fetchTrackLyrics(JF_SESSION, track, fetcher);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://media.example.com/jellyfin/Audio/tr-1/Lyrics");
  expect(calls[0]?.headers.Authorization).toContain('Token="jf-token"');
  expect(result.source).toBe("native");
  expect(result.synced).toBe(true);
  expect(result.lines).toEqual([
    { startSeconds: 2.5, text: "First" },
    { startSeconds: 10, text: "Second" },
    { startSeconds: null, text: "Untimed" },
  ]);
});

test("fetchTrackLyrics falls back to sidecar LRC on Jellyfin and Emby without leaking native probe", async () => {
  const jellyfinCalls: string[] = [];
  const jellyfinFetcher: FetchLike = async (url) => {
    const requestUrl = String(url);
    jellyfinCalls.push(requestUrl);
    if (requestUrl.endsWith("/Audio/tr-1/Lyrics")) {
      return new Response("", { status: 404 });
    }
    return textResponse("[00:01.00]Line one\n[00:03.5]Line two");
  };
  const mediaSources: MediaSource[] = [
    {
      Id: "src-1",
      MediaStreams: [
        {
          Index: 4,
          Type: "Lyric",
          Codec: "lrc",
          DeliveryUrl: "/Videos/tr-1/src-1/Stream.lrc",
        },
      ],
    },
  ];
  const track = makeTrack({ Id: "tr-1", Name: "Song", MediaSources: mediaSources });

  const jellyfinResult = await fetchTrackLyrics(JF_SESSION, track, jellyfinFetcher);
  expect(jellyfinCalls).toEqual([
    "https://media.example.com/jellyfin/Audio/tr-1/Lyrics",
    "https://media.example.com/jellyfin/Videos/tr-1/src-1/Stream.lrc?api_key=jf-token",
  ]);
  expect(jellyfinResult.source).toBe("lrc");
  expect(jellyfinResult.synced).toBe(true);
  expect(jellyfinResult.lines).toEqual([
    { startSeconds: 1, text: "Line one" },
    { startSeconds: 3.5, text: "Line two" },
  ]);

  // Emby 4.10 reports a sidecar .lrc as a Subtitle stream with Codec "lrc"
  // and embedded lyrics as a Subtitle stream Codec "text" titled "Lyrics".
  const embyTrack = makeTrack({
    Id: "tr-1",
    Name: "Song",
    MediaSources: [
      {
        Id: "src-1",
        MediaStreams: [
          {
            Index: 2,
            Type: "Subtitle",
            Codec: "text",
            Title: "Lyrics",
            IsExternal: false,
          },
          {
            Index: 3,
            Type: "Subtitle",
            Codec: "lrc",
            IsExternal: true,
          },
        ],
      },
    ],
  });
  const embyCalls: string[] = [];
  const embyFetcher: FetchLike = async (url) => {
    embyCalls.push(String(url));
    return textResponse("\uFEFF1\r\n00:00:02,000 --> 00:00:05,000\r\nEmby line\r\n");
  };
  const embyResult = await fetchTrackLyrics(EMBY_SESSION, embyTrack, embyFetcher);
  expect(embyCalls).toEqual([
    "https://media.example.com/emby/Videos/tr-1/src-1/Subtitles/3/Stream.srt?api_key=emby-token",
  ]);
  expect(embyResult).toEqual({
    synced: true,
    lines: [{ startSeconds: 2, text: "Emby line" }],
    source: "lrc",
  });
});

test("fetchTrackLyrics falls back to embedded Emby text lyrics as unsynced lines", async () => {
  const calls: string[] = [];
  const fetcher: FetchLike = async (url) => {
    calls.push(String(url));
    return textResponse("\uFEFF...\r\nLine one\r\nLine two");
  };
  const track = makeTrack({
    Id: "tr-1",
    Name: "Song",
    MediaSources: [
      {
        Id: "src-1",
        MediaStreams: [
          {
            Index: 2,
            Type: "Subtitle",
            Codec: "text",
            Title: "Lyrics",
            IsExternal: false,
          },
        ],
      },
    ],
  });

  const result = await fetchTrackLyrics(EMBY_SESSION, track, fetcher);
  expect(calls).toEqual([
    "https://media.example.com/emby/Videos/tr-1/src-1/Subtitles/2/Stream.txt?api_key=emby-token",
  ]);
  expect(result).toEqual({
    synced: false,
    lines: [
      { startSeconds: null, text: "..." },
      { startSeconds: null, text: "Line one" },
      { startSeconds: null, text: "Line two" },
    ],
    source: "lrc",
  });
});

test("parseSrtLyrics parses Emby-converted SRT cues and rejects empty input", () => {
  const parsed = parseSrtLyrics(
    "\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\nLine one\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,250\r\n長い\r\n二行\r\n",
  );
  expect(parsed).toEqual({
    synced: true,
    lines: [
      { startSeconds: 1.5, text: "Line one" },
      { startSeconds: 4, text: "長い 二行" },
    ],
    source: "lrc",
  });
  expect(parseSrtLyrics("   ")).toEqual({ synced: false, lines: [], source: "none" });
  expect(parseSrtLyrics("Plain static line")).toEqual({
    synced: false,
    lines: [{ startSeconds: null, text: "Plain static line" }],
    source: "lrc",
  });
});

test("parseSrtLyrics strips SRT/HTML and ASS inline tags from lyric text", () => {
  const parsed = parseSrtLyrics(
    [
      "1",
      "00:00:01,000 --> 00:00:02,000",
      "<i>Hello</i> <b>world</b>",
      "",
      "2",
      "00:00:03,000 --> 00:00:04,000",
      "{\\an8}<font color=\"#ffffff\">Styled</font><br>line",
    ].join("\r\n"),
  );
  expect(parsed).toEqual({
    synced: true,
    lines: [
      { startSeconds: 1, text: "Hello world" },
      { startSeconds: 3, text: "Styled line" },
    ],
    source: "lrc",
  });
});

test("fetchTrackLyrics falls back through lyric stream candidates by priority", async () => {
  const track = makeTrack({
    Id: "tr-1",
    Name: "Song",
    MediaSources: [
      {
        Id: "src-1",
        MediaStreams: [
          {
            Index: 2,
            Type: "Subtitle",
            Codec: "text",
            Title: "Lyrics",
            IsExternal: false,
          },
          {
            Index: 3,
            Type: "Subtitle",
            Codec: "lrc",
            IsExternal: true,
          },
        ],
      },
    ],
  });

  for (const failingSrt of [
    () => new Response("", { status: 404 }),
    () => textResponse("   "),
  ]) {
    const calls: string[] = [];
    const fetcher: FetchLike = async (url) => {
      const requestUrl = String(url);
      calls.push(requestUrl);
      if (requestUrl.includes("/Subtitles/3/Stream.srt")) {
        return failingSrt();
      }
      return textResponse("Fallback lyric");
    };

    const result = await fetchTrackLyrics(EMBY_SESSION, track, fetcher);
    expect(calls).toEqual([
      "https://media.example.com/emby/Videos/tr-1/src-1/Subtitles/3/Stream.srt?api_key=emby-token",
      "https://media.example.com/emby/Videos/tr-1/src-1/Subtitles/2/Stream.txt?api_key=emby-token",
    ]);
    expect(result).toEqual({
      synced: false,
      lines: [{ startSeconds: null, text: "Fallback lyric" }],
      source: "lrc",
    });
  }
});

test("fetchTrackLyrics degrades gracefully for missing, malformed, or failing lyric sources", async () => {
  const plainTrack = makeTrack({ Id: "tr-none", Name: "No Lyrics" });

  const nativeEmptyFetcher: FetchLike = async (url) => {
    if (String(url).includes("/Audio/")) {
      return jsonResponse({ Lyrics: [] });
    }
    return new Response("", { status: 404 });
  };
  expect(await fetchTrackLyrics(JF_SESSION, plainTrack, nativeEmptyFetcher)).toEqual({
    synced: false,
    lines: [],
    source: "none",
  });

  const failingFetcher: FetchLike = async () => {
    throw new Error("network down");
  };
  expect(await fetchTrackLyrics(JF_SESSION, plainTrack, failingFetcher)).toEqual({
    synced: false,
    lines: [],
    source: "none",
  });
  expect(await fetchTrackLyrics(EMBY_SESSION, plainTrack, failingFetcher)).toEqual({
    synced: false,
    lines: [],
    source: "none",
  });

  const malformedFetcher: FetchLike = async () => textResponse("   ");
  const lrcTrack = makeTrack({
    Id: "tr-lrc",
    Name: "Broken LRC",
    MediaSources: [
      {
        Id: "src-1",
        MediaStreams: [
          {
            Index: 1,
            Type: "Lyric",
            DeliveryUrl: "/emby/Audio/tr-lrc/lyrics.lrc",
          },
        ],
      },
    ],
  });
  expect(await fetchTrackLyrics(EMBY_SESSION, lrcTrack, malformedFetcher)).toEqual({
    synced: false,
    lines: [],
    source: "none",
  });
});

test("extractAudioQuality derives codec, technical fields, and concise badges", () => {
  const flacTrack = makeTrack({
    Id: "tr-flac",
    Name: "Lossless",
    MediaSources: [
      {
        Id: "src-1",
        Container: "flac",
        Bitrate: 4_600_000,
        MediaStreams: [
          {
            Index: 0,
            Type: "Audio",
            Codec: "flac",
            BitDepth: 24,
            SampleRate: 96_000,
            BitRate: 4_600_000,
            Channels: 2,
          },
        ],
      },
    ],
  });
  expect(extractAudioQuality(flacTrack)).toMatchObject({
    codec: "flac",
    bitDepth: 24,
    sampleRate: 96_000,
    bitrate: 4_600_000,
    channels: 2,
    badgeLabel: "FLAC 24/96",
  });

  const mp3Track = makeTrack({
    Id: "tr-mp3",
    Name: "Lossy",
    MediaSources: [
      {
        Id: "src-2",
        MediaStreams: [
          {
            Index: 0,
            Type: "Audio",
            Codec: "MP3",
            SampleRate: 44_100,
            BitRate: 320_000,
            Channels: 2,
          },
        ],
      },
    ],
  });
  expect(extractAudioQuality(mp3Track)).toMatchObject({
    codec: "mp3",
    sampleRate: 44_100,
    bitrate: 320_000,
    channels: 2,
    badgeLabel: "MP3 320k",
  });

  const containerOnly = makeTrack({
    Id: "tr-container",
    Name: "Container Only",
    MediaSources: [{ Id: "src-3", Container: "FLAC", MediaStreams: [] }],
  });
  expect(extractAudioQuality(containerOnly)).toMatchObject({
    codec: "flac",
    badgeLabel: "FLAC",
  });

  expect(extractAudioQuality(makeTrack({ Id: "tr-null", Name: "No Metadata" }))).toBe(null);
});

test("music playback reporting posts to flavor-prefixed session endpoints and never throws", async () => {
  const calls: Array<{ method: string; url: string; body?: string; headers: Record<string, string> }> =
    [];
  const fetcher: FetchLike = async (url, init) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(url),
      body: typeof init?.body === "string" ? init.body : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return jsonResponse({});
  };
  const payload = {
    ItemId: "tr-1",
    MediaSourceId: "src-1",
    PlaySessionId: "ps-1",
    PositionTicks: secondsToTicks(42),
  };

  await reportMusicPlaybackStart(JF_SESSION, payload, fetcher);
  await reportMusicPlaybackProgress(JF_SESSION, payload, fetcher);
  await reportMusicPlaybackStopped(JF_SESSION, payload, fetcher);

  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    "POST https://media.example.com/jellyfin/Sessions/Playing",
    "POST https://media.example.com/jellyfin/Sessions/Playing/Progress",
    "POST https://media.example.com/jellyfin/Sessions/Playing/Stopped",
  ]);
  expect(calls[0]?.headers.Authorization).toContain('Token="jf-token"');
  expect(JSON.parse(calls[0]!.body!)).toMatchObject({
    ItemId: "tr-1",
    MediaSourceId: "src-1",
    PlaySessionId: "ps-1",
    PositionTicks: secondsToTicks(42),
    PlayMethod: "DirectPlay",
    CanSeek: true,
  });
  expect(JSON.parse(calls[1]!.body!)).toMatchObject({
    EventName: "TimeUpdate",
    PositionTicks: secondsToTicks(42),
  });
  expect(JSON.parse(calls[2]!.body!)).toMatchObject({
    ItemId: "tr-1",
    MediaSourceId: "src-1",
    PlaySessionId: "ps-1",
    PositionTicks: secondsToTicks(42),
  });

  const failingFetcher: FetchLike = async () => {
    throw new Error("offline");
  };
  await reportMusicPlaybackStart(EMBY_SESSION, payload, failingFetcher);
  await reportMusicPlaybackProgress(EMBY_SESSION, payload, failingFetcher);
  await reportMusicPlaybackStopped(EMBY_SESSION, payload, failingFetcher);

  const serverErrorFetcher: FetchLike = async () => jsonResponse({}, 500);
  await reportMusicPlaybackStart(EMBY_SESSION, payload, serverErrorFetcher);
});

test("createMusicPlaylist tolerates an empty success body", async () => {
  const fetcher: FetchLike = async () => new Response(null, { status: 204 });
  const created: MusicPlaylist = await createMusicPlaylist(EMBY_SESSION, "Empty Body", [], fetcher);
  expect(created).toMatchObject({
    Id: "",
    Name: "Empty Body",
    Type: "Playlist",
    MediaType: "Audio",
  });
});
