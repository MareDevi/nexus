import { contentMotion, transition } from "../../theme/motion";
import { gridCardWidth, mediaLayout, posterHeight, visibleCards } from "../../theme/media";
import { t } from "nsh/i18n";
import { computed, Image, List, signal, Text, View, windowSize, type InputRef } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Button, Separator } from "nsh-shadcn";
import { PosterGridSkeleton } from "../../components/media/MediaSkeletons";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { PosterContextMenu } from "../../components/media/PosterContextMenu";
import { duplicateItemIds } from "../../components/media/posterMotion";
import { notifyPageScroll, uiLayout } from "../../theme/layout";
import { sourceItemKey, type MediaCard, type SourceIdentity } from "../../sources/catalog";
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
  const columns = computed(() => visibleCards(windowSize().width, mediaLayout.poster.portrait));
  const tileWidth = computed(() => gridCardWidth(windowSize().width));
  const estimatedRowHeight = computed(
    () => posterHeight(tileWidth()) + uiLayout.skeleton.gridRowCaptionHeight,
  );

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

  const visibleItems = computed<MediaCard[]>(() => {
    if (!query().trim() || searchState() === "failed") return [];
    if (showSearchSkeleton() && allItems().length === 0) return [];
    return filteredItems();
  });

  const duplicateIds = computed(() => duplicateItemIds(visibleItems()));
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

  function handleOpenSearchCard(item: MediaCard) {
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
      item.mergedSources,
    );
  }

  const filterTabs: { id: KindFilter; labelKey: "library.searchFilterAll" | "library.movie" | "library.series" | "library.episode" | "library.other" }[] = [
    { id: "all", labelKey: "library.searchFilterAll" },
    { id: "movie", labelKey: "library.movie" },
    { id: "series", labelKey: "library.series" },
    { id: "episode", labelKey: "library.episode" },
    { id: "other", labelKey: "library.other" },
  ];

  const activeFilterTabs = computed(() =>
    filterTabs.filter((tab) => tab.id === "all" || counts()[tab.id] > 0),
  );

  let searchInputRef: InputRef | null = null;

  const headerSlot = () => (
    <View style={{ width: "100%", gap: mediaLayout.gap, paddingBottom: mediaLayout.gap }}>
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
            <Each of={activeFilterTabs()} key={(tab) => tab.id}>
              {(tab) => {
                const active = () => kindFilter() === tab().id;
                return (
                  <Button
                    style={transition()}
                    label={`${t(tab().labelKey)} ${counts()[tab().id]}`}
                    variant={active() ? "default" : "outline"}
                    size="sm"
                    onPress={() => kindFilter.set(tab().id)}
                  />
                );
              }}
            </Each>
          </View>
        ) : null}
      </View>

      <Separator />
    </View>
  );

  const emptySlot = () => (
    !query().trim() ? (
      <View class="py-20 items-center gap-2">
        <Text class="text-foreground font-medium text-base">{t("library.searchIdleTitle")}</Text>
        <Text class="text-muted-foreground text-xs">{t("library.searchIdleHint")}</Text>
      </View>
    ) : showSearchSkeleton() && allItems().length === 0 ? (
      <PosterGridSkeleton tileWidth={tileWidth()} />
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
    ) : (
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
    )
  );

  return (
    <List
      each={visibleItems()}
      keyExtractor={(item, idx) =>
        item.sourceRef ? `${sourceItemKey(item.sourceRef)}:${idx}` : `${item.id}:${idx}`
      }
      numColumns={columns()}
      estimatedItemSize={estimatedRowHeight()}
      class="flex-1 bg-background"
      style={{ flex: 1, ...gridMotion }}
      contentClass="py-6 bg-background"
      contentStyle={{ paddingHorizontal: mediaLayout.gutter, gap: mediaLayout.gap }}
      smoothWheel
      onScrollEnd={() => notifyPageScroll()}
      onPrefetch={({ first, last }) => {
        const list = visibleItems();
        for (let i = first; i <= last && i < list.length; i++) {
          const url = list[i]?.image("portrait");
          if (url) void Image.prefetch(url);
        }
      }}
      header={headerSlot}
      empty={emptySlot}
    >
      {(item) => (
        <PosterContextMenu
          item={item}
          section="search"
          onOpenDetail={() => handleOpenSearchCard(item())}
          onPlayItem={props.onPlayItem}
        >
          <PosterTile
            item={item}
            width={tileWidth}
            route="library"
            section="search"
            pairPoster={() => !duplicateIds().has(item().id)}
            restorePoster={props.restorePoster}
            onOpen={() => handleOpenSearchCard(item())}
          />
        </PosterContextMenu>
      )}
    </List>
  );
}
