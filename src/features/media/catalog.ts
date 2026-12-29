import { computed } from "nsh";
import { activeHiddenHomeLibraryIds, multiServerBrowseEnabled } from "../../lib/config";
import { activeLibraryViews, activeServer } from "../../lib/emby/store";
import { resolveServerForSource } from "../../lib/emby/sourceSession";
import { resolveServerKind } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import { sources } from "../../sources";
import type { SourceIdentity } from "../../sources/catalog";
import { buildSmartCategoryShelves, type SmartCategoryShelf } from "./aggregateHome";
import { manualCategoryOverrides } from "./catalogIndex";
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

function cards(items: ReturnType<typeof libraryItems>) {
  const { url, source, identity } = activeSource();
  return items.map(item => source.card(url, item, identity));
}

export const collections = computed(() => {
  const { url, source, identity } = activeSource();
  return activeLibraryViews().map(view => source.collection(url, view, identity));
});

export const shelves = computed(() => {
  if (aggregatedHomeCards() !== null) return [];
  const { url, source, identity } = activeSource();
  const hidden = activeHiddenHomeLibraryIds();
  return homeShelves()
    .filter((shelf) => !hidden.has(shelf.view.Id))
    .map(shelf => ({
      view: source.collection(url, shelf.view, identity),
      items: cards(shelf.items),
    }));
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
  return detailSimilar().map(item => source.card(url, item, identity));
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
