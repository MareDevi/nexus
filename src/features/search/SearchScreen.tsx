import { contentMotion, transition } from "../../theme/motion";
import { gridCardWidth, mediaLayout, posterHeight } from "../../theme/media";
import { t } from "nsh/i18n";
import { computed, Scroll, signal, Text, View, windowSize } from "nsh";
import { Button, Input, Separator, Skeleton } from "nsh-shadcn";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { PosterContextMenu } from "../../components/media/PosterContextMenu";
import { duplicateItemIds } from "../../components/media/posterMotion";
import type { MediaCard } from "../../sources/catalog";
import {
  cancelGlobalSearch,
  runGlobalSearch,
  searchResults,
  searchState,
} from "../media/store";

type KindFilter = "all" | MediaCard["kind"];

export interface SearchScreenProps extends PosterNavigation {
  onPlayItem?: (itemId: string) => void;
}

export function SearchScreen(props: SearchScreenProps) {
  const query = signal(searchResults()?.query ?? "");
  const kindFilter = signal<KindFilter>("all");
  const tileWidth = () => gridCardWidth(windowSize().width);

  const allItems = computed<MediaCard[]>(() => searchResults()?.items ?? []);
  const counts = computed(() => {
    const map: Record<KindFilter, number> = { all: 0, movie: 0, series: 0, episode: 0, other: 0 };
    for (const item of allItems()) {
      map.all++;
      map[item.kind]++;
    }
    return map;
  });

  const filteredItems = computed<MediaCard[]>(() => {
    const filter = kindFilter();
    if (filter === "all") return allItems();
    return allItems().filter((item) => item.kind === filter);
  });

  const gridMotion = contentMotion(() => `${searchResults()?.query ?? ""}:${kindFilter()}`);

  function handleQueryChange(next: string) {
    query.set(next);
    if (!next.trim()) {
      kindFilter.set("all");
      cancelGlobalSearch();
      return;
    }
    runGlobalSearch(next);
  }

  function handleClear() {
    query.set("");
    kindFilter.set("all");
    cancelGlobalSearch();
  }

  const filterTabs: { id: KindFilter; labelKey: "library.searchFilterAll" | "library.movie" | "library.series" | "library.episode" | "library.other" }[] = [
    { id: "all", labelKey: "library.searchFilterAll" },
    { id: "movie", labelKey: "library.movie" },
    { id: "series", labelKey: "library.series" },
    { id: "episode", labelKey: "library.episode" },
    { id: "other", labelKey: "library.other" },
  ];

  return (
    <Scroll class="flex-1 bg-background" contentStyle={{ width: "100%" }} smoothWheel>
      <View
        class="py-6 bg-background"
        style={{ width: "100%", paddingHorizontal: mediaLayout.gutter, gap: mediaLayout.gap }}
      >
        <View class="w-full max-w-2xl self-center gap-3">
          <Text class="text-foreground font-semibold text-xl">{t("library.searchTitle")}</Text>
          <View class="flex-row items-center gap-2">
            <View class="flex-1 min-w-0">
              <Input
                value={query()}
                placeholder={t("library.searchInputPlaceholder")}
                onChange={(e) => handleQueryChange(e.value)}
                onSubmit={() => {
                  if (query().trim()) runGlobalSearch(query());
                }}
              />
            </View>
            {query().trim() ? (
              <Button
                style={transition()}
                label={t("library.searchClear")}
                variant="outline"
                size="sm"
                onPress={handleClear}
              />
            ) : null}
          </View>

          {allItems().length > 0 ? (
            <View class="flex-row flex-wrap items-center gap-2">
              {filterTabs
                .filter((tab) => tab.id === "all" || counts()[tab.id] > 0)
                .map((tab) => {
                  const active = () => kindFilter() === tab.id;
                  return (
                    <Button
                      style={transition()}
                      label={`${t(tab.labelKey)} ${counts()[tab.id]}`}
                      variant={active() ? "default" : "outline"}
                      size="sm"
                      onPress={() => kindFilter.set(tab.id)}
                    />
                  );
                })}
            </View>
          ) : null}
        </View>

        <Separator />

        {!query().trim() ? (
          <View class="py-20 items-center gap-2">
            <Text class="text-foreground font-medium text-base">{t("library.searchIdleTitle")}</Text>
            <Text class="text-muted-foreground text-xs">{t("library.searchIdleHint")}</Text>
          </View>
        ) : searchState() === "loading" && allItems().length === 0 ? (
          <View
            style={{
              width: "100%",
              flexDirection: "row",
              flexWrap: "wrap",
              gap: mediaLayout.gap,
            }}
          >
            {Array.from({ length: 6 }, () => (
              <Skeleton style={{ width: tileWidth(), height: posterHeight(tileWidth()) }} />
            ))}
          </View>
        ) : searchState() === "failed" ? (
          <View class="py-16 items-center gap-3">
            <Text class="text-foreground font-medium text-sm">{t("library.searchFailed")}</Text>
            <Button
              style={transition()}
              label={t("library.searchRetry")}
              variant="default"
              size="sm"
              onPress={() => runGlobalSearch(query())}
            />
          </View>
        ) : filteredItems().length === 0 ? (
          <View class="py-16 items-center gap-3">
            <Text class="text-foreground font-medium text-base">
              {t("library.searchNoMatchTitle", { query: query().trim() })}
            </Text>
            <Text class="text-muted-foreground text-xs">{t("library.searchNoMatchHint")}</Text>
            <Button
              style={transition()}
              label={t("library.searchClear")}
              variant="outline"
              size="sm"
              onPress={handleClear}
            />
          </View>
        ) : (
          <View
            style={{
              ...gridMotion,
              width: "100%",
              flexDirection: "row",
              flexWrap: "wrap",
              gap: mediaLayout.gap,
            }}
          >
            {(() => {
              const list = filteredItems();
              const duplicates = duplicateItemIds(list);
              return list.map((item) => (
                <PosterContextMenu
                  item={item}
                  section="search"
                  onOpenDetail={props.onOpenDetail}
                  onPlayItem={props.onPlayItem}
                >
                  <PosterTile
                    item={item}
                    width={tileWidth()}
                    route="library"
                    section="search"
                    pairPoster={!duplicates.has(item.id)}
                    restorePoster={props.restorePoster}
                    onOpen={props.onOpenDetail}
                  />
                </PosterContextMenu>
              ));
            })()}
          </View>
        )}
      </View>
    </Scroll>
  );
}
