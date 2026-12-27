import { computed } from "nsh";
import { activeHiddenHomeLibraryIds } from "../../lib/config";
import { activeLibraryViews, activeServer } from "../../lib/emby/store";
import { sources } from "../../sources";
import {
  libraryItems, favoriteItems, resumeItems, latestItems, nextUpItems, homeShelves, detailSimilar,
} from "./store";

function cards(items: ReturnType<typeof libraryItems>) {
  const url = activeServer()?.url ?? "";
  return items.map(item => sources.emby.card(url, item));
}

export const collections = computed(() => {
  const url = activeServer()?.url ?? "";
  return activeLibraryViews().map(view => sources.emby.collection(url, view));
});

export const shelves = computed(() => {
  const url = activeServer()?.url ?? "";
  const hidden = activeHiddenHomeLibraryIds();
  return homeShelves()
    .filter((shelf) => !hidden.has(shelf.view.Id))
    .map(shelf => ({
      view: sources.emby.collection(url, shelf.view),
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
