import type { MediaItem, MediaSessionAuth } from "../../lib/mediabrowser/media";
import type { MediaLibraryView } from "../../lib/mediabrowser/types";
import type { Catalog, Collection, MediaCard } from "../catalog";
import {
  openMediaBrowserCatalog,
  toMediaBrowserCard,
  toMediaBrowserCollection,
} from "../emby/catalog";

export function toJellyfinCollection(url: string, view: MediaLibraryView): Collection {
  return toMediaBrowserCollection("jellyfin", url, view);
}

export function toJellyfinMediaCard(url: string, item: MediaItem): MediaCard {
  return toMediaBrowserCard("jellyfin", url, item);
}

export function openJellyfinCatalog(
  session: MediaSessionAuth,
): Catalog<MediaItem, MediaLibraryView> {
  return openMediaBrowserCatalog("jellyfin", session);
}
