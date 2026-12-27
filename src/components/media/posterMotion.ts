export type PosterRoute = "home" | "library" | "favorites";

export interface PosterViewport {
  width: number;
  height: number;
}

export interface PosterPair {
  key: string;
  image: string;
  viewport: PosterViewport;
}

export interface PosterOrigin {
  route: PosterRoute;
  section: string;
  itemId: string;
  poster?: PosterPair;
}

export function posterPairKey(
  route: PosterRoute,
  section: string,
  itemId: string,
  variant: "portrait" | "landscape" = "portrait",
): string {
  return JSON.stringify([route, section, itemId, variant]);
}

export function duplicateItemIds(items: ReadonlyArray<{ id: string }>): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) duplicates.add(item.id);
    seen.add(item.id);
  }
  return duplicates;
}

export function matchingPosterKey(
  pair: PosterPair | undefined,
  imageUrl: string | null | undefined,
  viewport: PosterViewport,
): string | undefined {
  if (!pair || !imageUrl || pair.image !== imageUrl) return undefined;
  if (pair.viewport.width !== viewport.width || pair.viewport.height !== viewport.height) {
    return undefined;
  }
  return pair.key;
}

export function resolvePosterRestore(
  returning: PosterOrigin | undefined,
  route: PosterRoute,
  section: string,
  itemId: string,
  hasScrollOffset: boolean,
): PosterOrigin | undefined {
  if (!returning || returning.route !== route || returning.section !== section || returning.itemId !== itemId) {
    return undefined;
  }
  if (returning.poster && hasScrollOffset) {
    return { route, section, itemId };
  }
  return returning;
}
