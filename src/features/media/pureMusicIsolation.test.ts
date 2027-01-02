import { expect, test } from "nsh/test";
import { StateStore } from "nexus-native";
import {
  persistActiveSourceRef,
  reloadSourcesFromStore,
  saveMediaServer,
} from "../../lib/config";
import {
  activeLibraryViews,
  activeVideoLibraryViews,
  hasAnyVideoLibrary,
} from "../../lib/emby/store";
import { deleteCredential, saveCredential } from "../../lib/credentials";
import { resetAccountGenerations } from "../../lib/emby/sourceSession";
import { resetRouteRuntimeState } from "../../lib/mediabrowser/routes";
import type { Catalog } from "../../sources/catalog";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { EmbyLibraryView } from "../../lib/emby/types";
import { collections } from "./catalog";
import {
  homeShelves,
  latestItems,
  libraryItems,
  loadHomeFeed,
  loadLibraryFeed,
  resetMediaCaches,
  resetMediaCatalogOpenerForTest,
  resumeItems,
  selectedLibraryId,
  setMediaCatalogOpenerForTest,
} from "./store";

function cleanupSources(ids: string[]): void {
  for (const id of ids) {
    StateStore.purgeSource(id);
  }
  reloadSourcesFromStore();
}

const musicView: EmbyLibraryView = { Id: "view-music", Name: "Music", CollectionType: "music" };
const movieView: EmbyLibraryView = { Id: "view-movies", Name: "Movies", CollectionType: "movies" };

const audioItem: EmbyMediaItem = { Id: "audio-1", Name: "Track", Type: "Audio" };
const albumItem: EmbyMediaItem = { Id: "album-1", Name: "Album", Type: "MusicAlbum" };
const movieItem: EmbyMediaItem = { Id: "movie-1", Name: "Movie", Type: "Movie" };

function cleanupTest(srvId: string, credId: string): void {
  resetMediaCatalogOpenerForTest();
  resetMediaCaches();
  activeLibraryViews.set([]);
  persistActiveSourceRef(null);
  deleteCredential(credId);
  cleanupSources([srvId]);
  resetRouteRuntimeState();
  resetAccountGenerations();
}

test("music views and music media items stay out of video home and library feeds", async () => {
  const now = Date.now();
  const srvId = `test-video-music-${now}`;
  const credId = crypto.randomUUID();
  const calls = {
    homeViews: [] as EmbyLibraryView[][],
    listParents: [] as Array<string | undefined>,
  };

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  activeLibraryViews.set([]);

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-video" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-video-music",
        kind: "emby",
        name: "Mixed Server",
        url: "http://10.0.0.2:8096",
        userId: "u-1",
        username: "alice",
        credentialId: credId,
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);

    const fakeCatalog: Catalog<EmbyMediaItem, EmbyLibraryView> = {
      collections: async () => [musicView, movieView],
      home: async (views) => {
        calls.homeViews.push(views);
        return {
          resume: [audioItem, movieItem],
          nextUp: [],
          latest: [albumItem, audioItem, movieItem],
          shelves: [
            { view: musicView, items: [albumItem] },
            ...views.map((view) => ({ view, items: [movieItem] })),
          ],
        };
      },
      list: async (query) => {
        calls.listParents.push(query.parentId);
        return {
          items: query.parentId === musicView.Id ? [albumItem] : [movieItem, audioItem],
          totalCount: 2,
          nextCursor: null,
        };
      },
      search: async () => [],
      detail: async () => movieItem,
      similar: async () => [],
      episodes: async () => [],
    };
    setMediaCatalogOpenerForTest(() => fakeCatalog);

    await loadHomeFeed(true);

    expect(activeLibraryViews().map((view) => view.Id)).toEqual([musicView.Id, movieView.Id]);
    expect(activeVideoLibraryViews().map((view) => view.Id)).toEqual([movieView.Id]);
    expect(hasAnyVideoLibrary()).toBe(true);
    expect(collections().map((collection) => collection.id)).toEqual([movieView.Id]);
    expect(calls.homeViews[0]?.map((view) => view.Id)).toEqual([movieView.Id]);
    expect(latestItems().map((item) => item.Id)).toEqual([movieItem.Id]);
    expect(resumeItems().map((item) => item.Id)).toEqual([movieItem.Id]);
    expect(homeShelves().some((shelf) => shelf.view.Id === musicView.Id)).toBe(false);
    expect(homeShelves().map((shelf) => shelf.view.Id)).toEqual([movieView.Id]);

    await loadLibraryFeed(undefined, true);
    expect(selectedLibraryId()).toBe(movieView.Id);
    expect(calls.listParents.at(-1)).toBe(movieView.Id);
    expect(libraryItems().map((item) => item.Id)).toEqual([movieItem.Id]);

    // Selecting a music view is ignored by the video library feed.
    await loadLibraryFeed(musicView.Id, true);
    expect(selectedLibraryId()).toBe(movieView.Id);
    expect(calls.listParents.at(-1)).toBe(movieView.Id);
    expect(calls.listParents).not.toContain(musicView.Id);
    expect(libraryItems().map((item) => item.Id)).toEqual([movieItem.Id]);
  } finally {
    cleanupTest(srvId, credId);
  }
});

test("pure music server exposes no video libraries, home items, or library selection", async () => {
  const now = Date.now();
  const srvId = `test-pure-music-${now}`;
  const credId = crypto.randomUUID();
  const calls = { listParents: [] as Array<string | undefined> };

  resetRouteRuntimeState();
  resetAccountGenerations();
  resetMediaCaches();
  activeLibraryViews.set([]);

  try {
    expect(saveCredential(credId, { type: "token", token: "tok-music" })).toBe(true);
    expect(
      saveMediaServer({
        id: srvId,
        externalId: "ext-pure-music",
        kind: "emby",
        name: "Music Only",
        url: "http://10.0.0.3:8096",
        userId: "u-2",
        username: "bob",
        credentialId: credId,
      }),
    ).toBe(true);
    expect(persistActiveSourceRef({ kind: "emby", id: srvId })).toBe(true);

    const fakeCatalog: Catalog<EmbyMediaItem, EmbyLibraryView> = {
      collections: async () => [musicView],
      home: async () => ({
        resume: [audioItem],
        nextUp: [],
        latest: [albumItem, audioItem],
        shelves: [{ view: musicView, items: [albumItem] }],
      }),
      list: async (query) => {
        calls.listParents.push(query.parentId);
        return {
          items: [albumItem, audioItem],
          totalCount: 2,
          nextCursor: null,
        };
      },
      search: async () => [],
      detail: async () => albumItem,
      similar: async () => [],
      episodes: async () => [],
    };
    setMediaCatalogOpenerForTest(() => fakeCatalog);

    await loadHomeFeed(true);

    expect(activeLibraryViews().map((view) => view.Id)).toEqual([musicView.Id]);
    expect(activeVideoLibraryViews()).toEqual([]);
    expect(hasAnyVideoLibrary()).toBe(false);
    expect(collections()).toEqual([]);
    expect(latestItems()).toEqual([]);
    expect(resumeItems()).toEqual([]);
    expect(homeShelves()).toEqual([]);

    await loadLibraryFeed(undefined, true);
    expect(selectedLibraryId()).toBe("");
    expect(calls.listParents).not.toContain(musicView.Id);
    expect(libraryItems()).toEqual([]);
  } finally {
    cleanupTest(srvId, credId);
  }
});
