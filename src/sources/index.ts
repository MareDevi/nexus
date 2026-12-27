import { openEmbyCatalog, toCollection, toMediaCard } from "./emby/catalog";
import {
  openJellyfinCatalog,
  toJellyfinCollection,
  toJellyfinMediaCard,
} from "./jellyfin/catalog";

export const sources = {
  emby: { openCatalog: openEmbyCatalog, collection: toCollection, card: toMediaCard },
  jellyfin: {
    openCatalog: openJellyfinCatalog,
    collection: toJellyfinCollection,
    card: toJellyfinMediaCard,
  },
} as const;

export type SourceKind = keyof typeof sources;
