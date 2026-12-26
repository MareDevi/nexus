import { computed } from "nsh";
import { activeLibraryViews, activeServer } from "../../lib/emby/store";
import { toCollection, toMediaCard } from "../../sources/emby/catalog";
import {
  libraryItems, favoriteItems, resumeItems, latestItems, nextUpItems, homeShelves, detailSimilar,
} from "./store";

function cards(items: ReturnType<typeof libraryItems>) {
  const url = activeServer()?.url ?? "";
  return items.map(item => toMediaCard(url, item));
}

export const collections = computed(() => {
  const url = activeServer()?.url ?? "";
  return activeLibraryViews().map(view => toCollection(url, view));
});

export const shelves = computed(() => {
  const url = activeServer()?.url ?? "";
  return homeShelves().map(shelf => ({
    view: toCollection(url, shelf.view),
    items: cards(shelf.items),
  }));
});

export const libraryCards = computed(() => cards(libraryItems()));
export const favoriteCards = computed(() => cards(favoriteItems()));
export const similarCards = computed(() => cards(detailSimilar()));
export const resumeCards = computed(() => cards(resumeItems()));
export const latestCards = computed(() => cards(latestItems()));
export const nextUpCards = computed(() => cards(nextUpItems()));

export function featuredItem(id: string) {
  return resumeItems().find(item => item.Id === id) ?? latestItems().find(item => item.Id === id);
}
