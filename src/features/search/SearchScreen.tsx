import { contentMotion, transition } from "../../theme/motion";
import { gridCardWidth, mediaLayout, posterHeight } from "../../theme/media";
import { t } from "nsh/i18n";
import { computed, Scroll, signal, Text, View, windowSize, type InputRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Button, Separator, Skeleton } from "nsh-shadcn";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { PosterContextMenu } from "../../components/media/PosterContextMenu";
import { duplicateItemIds } from "../../components/media/posterMotion";
import { notifyPageScroll } from "../../theme/layout";
import type { MediaCard, SourceIdentity } from "../../sources/catalog";
import {
  cancelGlobalSearch,
  runGlobalSearch,
  searchResults,
  searchScope,
  searchState,
  setDetailMergedSources,
  setSearchScope,
  showSearchSkeleton,
} from "../media/store";
import { savedServers } from "../../lib/emby/store";

type KindFilter = "all" | MediaCard["kind"];

export interface SearchScreenProps extends PosterNavigation {
  onPlayItem?: (itemId: string, targetSource?: SourceIdentity) => void;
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
    if (filter === "all" || counts()[filter] === 0) return allItems();
    return allItems().filter((item) => item.kind === filter);
  });

  const gridMotion = contentMotion(() => `${searchResults()?.query ?? ""}:${kindFilter()}`);

  function handleQueryChange(next: string) {
    query.set(next);
    kindFilter.set("all");
    if (!next.trim()) {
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

  let searchInputRef: InputRef | null = null;

  return (
    <Scroll
      class="flex-1 bg-background"
      contentStyle={{ width: "100%" }}
      smoothWheel
      onScroll={() => notifyPageScroll()}
    >
      <View
        class="py-6 bg-background"
        style={{ width: "100%", paddingHorizontal: mediaLayout.gutter, gap: mediaLayout.gap }}
      >
        <View class="w-full max-w-2xl self-center gap-3">
          <Text class="text-foreground font-semibold text-xl">{t("library.searchTitle")}</Text>
          <View class="flex-row items-center gap-2">
            <View class="flex-1 min-w-0">
              <BaseInput
                ref={(r) => {
                  searchInputRef = r;
                  if (r) setTimeout(() => searchInputRef?.focus(), 0);
                }}
                value={query()}
                placeholder={t("library.searchInputPlaceholder")}
                class="h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm text-foreground focus-visible:ring-2 focus-visible:ring-ring"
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

          {savedServers().length > 1 ? (
            <View class="flex-row items-center gap-2">
              <Button
                style={transition()}
                label={t("library.searchScopeAll")}
                variant={searchScope() === "all" ? "secondary" : "outline"}
                size="sm"
                onPress={() => setSearchScope("all")}
              />
              <Button
                style={transition()}
                label={t("library.searchScopeCurrent")}
                variant={searchScope() === "current" ? "secondary" : "outline"}
                size="sm"
                onPress={() => setSearchScope("current")}
              />
            </View>
          ) : null}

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
        ) : showSearchSkeleton() && allItems().length === 0 ? (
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
              const handleOpenSearchCard = (item: MediaCard) => {
                setDetailMergedSources(item.mergedSources ?? []);
                const primarySource = item.mergedSources?.[0];
                const targetSource: SourceIdentity | undefined = primarySource
                  ? {
                      sourceId: primarySource.sourceId,
                      sourceName: primarySource.sourceName,
                      serverKind: primarySource.serverKind,
                      userId: primarySource.userId,
                    }
                  : item.sourceRef
                    ? {
                        sourceId: item.sourceRef.sourceId,
                        sourceName: item.sourceRef.sourceName,
                        serverKind: item.sourceRef.serverKind,
                        userId: item.sourceRef.userId,
                      }
                    : undefined;
                props.onOpenDetail(
                  primarySource?.itemId ?? item.id,
                  undefined,
                  undefined,
                  undefined,
                  targetSource,
                );
              };
              return list.map((item) => (
                <PosterContextMenu
                  item={item}
                  section="search"
                  onOpenDetail={() => handleOpenSearchCard(item)}
                  onPlayItem={props.onPlayItem}
                >
                  <PosterTile
                    item={item}
                    width={tileWidth()}
                    route="library"
                    section="search"
                    pairPoster={!duplicates.has(item.id)}
                    restorePoster={props.restorePoster}
                    onOpen={() => handleOpenSearchCard(item)}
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
