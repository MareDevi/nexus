import { computed } from "nsh";
import type { EmbyMediaItem } from "../../lib/emby/media";
import type { MediaCard } from "../../sources/catalog";
import { activeHiddenHomeLibraryIds, multiServerBrowseEnabled } from "../../lib/config";
import {
  activeServer,
  activeVideoLibraryViews,
  isMusicLibraryView,
} from "../../lib/emby/store";
import { resolveServerForSource } from "../../lib/emby/sourceSession";
import { resolveServerKind } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import { sources } from "../../sources";
import type { SourceIdentity } from "../../sources/catalog";
import { buildSmartCategoryShelves, type SmartCategoryShelf } from "./aggregateHome";
import { manualCategoryOverrides } from "./catalogPreferences";
import {
  aggregatedHomeCards,
  aggregatedLibraryCards,
  libraryItems,
  favoriteItems,
  resumeItems,
  latestItems,
  nextUpItems,
  homeShelves,
  detailSimilar,
  detailSource,
} from "./store";

function activeSource() {
  const server = activeServer();
  const kind = resolveServerKind(server);
  const url = server ? resolveActiveRouteUrl(server) : "";
  const identity: SourceIdentity | undefined = server
    ? {
        sourceId: server.id,
        sourceName: server.name,
        serverKind: kind,
        userId: server.userId,
      }
    : undefined;
  return { url, source: sources[kind], identity };
}

const cardCache = new WeakMap<EmbyMediaItem, { key: string; card: MediaCard }>();

function cachedCard(
  url: string,
  source: (typeof sources)[keyof typeof sources],
  item: EmbyMediaItem,
  identity: SourceIdentity | undefined,
  cacheKey: string,
): MediaCard {
  const cached = cardCache.get(item);
  if (cached && cached.key === cacheKey) return cached.card;
  const card = source.card(url, item, identity);
  cardCache.set(item, { key: cacheKey, card });
  return card;
}

function cards(items: ReturnType<typeof libraryItems>) {
  const { url, source, identity } = activeSource();
  const cacheKey = `${identity?.sourceId ?? ""}|${identity?.userId ?? ""}|${identity?.serverKind ?? ""}|${url}`;
  return items.map(item => cachedCard(url, source, item, identity, cacheKey));
}

export const collections = computed(() => {
  const { url, source, identity } = activeSource();
  return activeVideoLibraryViews().map(view => source.collection(url, view, identity));
});

export const shelves = computed(() => {
  if (aggregatedHomeCards() !== null) return [];
  const { url, source, identity } = activeSource();
  const hidden = activeHiddenHomeLibraryIds();
  return homeShelves()
    .filter((shelf) => !isMusicLibraryView(shelf.view) && !hidden.has(shelf.view.Id))
    .map(shelf => ({
      view: source.collection(url, shelf.view, identity),
      items: cards(shelf.items),
    }))
    .filter(shelf => shelf.items.length > 0);
});

function detailCardSource() {
  const src = detailSource();
  const server = src ? resolveServerForSource(src) : activeServer();
  const kind = src?.serverKind ?? resolveServerKind(server);
  const url = server ? resolveActiveRouteUrl(server) : "";
  const identity: SourceIdentity | undefined =
    src ??
    (server
      ? {
          sourceId: server.id,
          sourceName: server.name,
          serverKind: kind,
          userId: server.userId,
        }
      : undefined);
  return { url, source: sources[kind], identity };
}

export const libraryCards = computed(() => aggregatedLibraryCards() ?? cards(libraryItems()));
export const favoriteCards = computed(() => cards(favoriteItems()));
export const similarCards = computed(() => {
  const { url, source, identity } = detailCardSource();
  const cacheKey = `${identity?.sourceId ?? ""}|${identity?.userId ?? ""}|${identity?.serverKind ?? ""}|${url}`;
  return detailSimilar().map(item => cachedCard(url, source, item, identity, cacheKey));
});
export const resumeCards = computed(() => aggregatedHomeCards()?.resume ?? cards(resumeItems()));
export const latestCards = computed(() => aggregatedHomeCards()?.latest ?? cards(latestItems()));
export const nextUpCards = computed(() => aggregatedHomeCards()?.nextUp ?? cards(nextUpItems()));
export const homeSmartShelves = computed<SmartCategoryShelf[]>(() => {
  if (!multiServerBrowseEnabled()) return [];
  const aggregated = aggregatedHomeCards();
  if (aggregated !== null) return aggregated.categoryShelves;
  return buildSmartCategoryShelves(
    [...latestCards(), ...shelves().flatMap((shelf) => shelf.items)],
    { manualOverrides: manualCategoryOverrides() },
  );
});

export function featuredItem(id: string) {
  return resumeItems().find(item => item.Id === id) ?? latestItems().find(item => item.Id === id);
}
