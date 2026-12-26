import { openEmbyCatalog, toCollection, toMediaCard } from "./emby/catalog";

export const sources = {
  emby: { openCatalog: openEmbyCatalog, collection: toCollection, card: toMediaCard },
} as const;

export type SourceKind = keyof typeof sources;
