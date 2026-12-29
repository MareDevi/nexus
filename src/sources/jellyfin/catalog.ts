import type { MediaItem, MediaSessionAuth } from "../../lib/mediabrowser/media";
import type { MediaLibraryView } from "../../lib/mediabrowser/types";
import type { Catalog, Collection, MediaCard, SourceIdentity } from "../catalog";
import {
  openMediaBrowserCatalog,
  toMediaBrowserCard,
  toMediaBrowserCollection,
} from "../emby/catalog";

export function toJellyfinCollection(
  url: string,
  view: MediaLibraryView,
  source?: SourceIdentity,
): Collection {
  return toMediaBrowserCollection("jellyfin", url, view, source);
}

export function toJellyfinMediaCard(
  url: string,
  item: MediaItem,
  source?: SourceIdentity,
): MediaCard {
  return toMediaBrowserCard("jellyfin", url, item, source);
}

export function openJellyfinCatalog(
  session: MediaSessionAuth,
  source?: SourceIdentity,
): Catalog<MediaItem, MediaLibraryView> {
  return openMediaBrowserCatalog("jellyfin", session, source);
}
