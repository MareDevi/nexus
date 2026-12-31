import { animateLocalLayout, cardFeedback, contentMotion, reducedMotion, transition } from "../../theme/motion";
import { uiLayout } from "../../theme/layout";
import { t } from "nsh/i18n";
import { mediaLayout, gridCardWidth, posterHeight, visibleCards } from "../../theme/media";
import { computed, Image, List, Scroll, signal, Text, View, windowSize, type AnimatedValue, type ListRef, type ScrollRef, type ViewRef } from "nsh";
import { Button, Select, Separator, Switch } from "nsh-shadcn";
import { PosterGridSkeleton } from "../../components/media/MediaSkeletons";
import { PosterContextMenu } from "../../components/media/PosterContextMenu";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { duplicateItemIds } from "../../components/media/posterMotion";
import { sourceItemKey, type LibrarySortKey, type MediaCard } from "../../sources/catalog";
import { multiServerBrowseEnabled } from "../../lib/config";
import { collections, favoriteCards, libraryCards } from "../media/catalog";
import {
  classifyWork,
  type SmartCategory,
} from "../media/classification";
import {
  libraryCategoryMappings,
  libraryMappingKey,
  manualCategoryOverrides,
} from "../media/catalogIndex";
import {
  browsePosition,
  libraryServerStatuses,
  librarySortBy,
  libraryTotalCount,
  libraryUnwatchedOnly,
  loadLibraryFeed,
  loadMore,
  pages,
  retryFailedLibraryServers,
  selectedLibraryId,
  selectedSmartCategory,
  showLibrarySkeleton,
} from "../media/store";

export interface LibraryScreenProps extends PosterNavigation {
  mode: "library" | "favorites";
  scrollY?: AnimatedValue;
  onPlayItem?: (itemId: string) => void;
}

const sortOptions = () => [
  { value: "DateCreated", title: t("library.date") },
  { value: "CommunityRating", title: t("library.rating") },
  { value: "ProductionYear", title: t("library.year") },
  { value: "SortName", title: t("library.name") },
];

type SmartCategoryFilter = SmartCategory | "all";

const smartCategoryOptions = (): Array<{ value: SmartCategoryFilter; label: string }> => [
  { value: "all", label: t("library.categoryAll") },
  { value: "movies", label: t("library.categoryMovies") },
  { value: "series", label: t("library.categorySeries") },
  { value: "animation", label: t("library.categoryAnimation") },
  { value: "anime", label: t("library.categoryAnime") },
  { value: "variety", label: t("library.categoryVariety") },
  { value: "movie-cn", label: t("library.categoryMovieCn") },
  { value: "movie-jp-kr", label: t("library.categoryMovieJpKr") },
  { value: "movie-western", label: t("library.categoryMovieWestern") },
];

export function LibraryScreen(props: LibraryScreenProps) {
  const page = () => pages[props.mode]();
  const activeCollection = computed(() =>
    collections().find((view) => view.id === selectedLibraryId()) ?? collections()[0],
  );
  const items = computed<MediaCard[]>(() => {
    if (props.mode === "favorites") return favoriteCards();
    const list = libraryCards();
    if (!multiServerBrowseEnabled()) return list;
    const category = selectedSmartCategory();
    if (category === "all") return list;
    const manualMap = manualCategoryOverrides();
    const mappingMap = libraryCategoryMappings();
    const libId = selectedLibraryId();
    const libraryName = activeCollection()?.title;
    return list.filter((card) => {
      const itemKey = card.sourceRef ? sourceItemKey(card.sourceRef) : card.id;
      const manualCategories = manualMap[itemKey] ?? manualMap[card.id];
      const libraryMappedCategories =
        card.sourceId && libId ? mappingMap[libraryMappingKey(card.sourceId, libId)] : undefined;
      return classifyWork({
        kind: card.kind,
        genres: card.genres,
        tags: card.tags,
        productionLocations: card.productionLocations,
        libraryName,
        manualCategories,
        libraryMappedCategories,
      }).categories.includes(category);
    });
  });

  const duplicateIds = computed(() => duplicateItemIds(items()));
  const columns = computed(() => visibleCards(windowSize().width, mediaLayout.poster.portrait));
  const tileWidth = computed(() => gridCardWidth(windowSize().width));
  const estimatedRowHeight = computed(
    () => posterHeight(tileWidth()) + uiLayout.skeleton.gridRowCaptionHeight,
  );
  const showingSkeleton = computed(() => props.mode === "library" && showLibrarySkeleton());
  const visibleItems = computed<MediaCard[]>(() => (showingSkeleton() ? [] : items()));

  let mainListRef: ListRef | null = null;
  let collectionScrollRef: ScrollRef | null = null;
  let libraryHeaderRef: ViewRef | null = null;
  let collectionScrollX = 0;
  let chipContentWidth = 0;
  let chipViewWidth = 0;
  const chipCanScrollStart = signal(false);
  const chipCanScrollEnd = signal(true);
  const collectionViewport = computed(() => Math.max(0, windowSize().width - 2 * mediaLayout.gutter));
  const collectionsOverflow = computed(() => {
    const count = collections().length;
    if (count <= 1) return false;
    const chip = mediaLayout.collectionChip;
    const contentWidth = count * chip.width + (count - 1) * chip.gap;
    return contentWidth > collectionViewport();
  });
  function updateChipEdges(x: number, contentWidth: number, viewWidth: number) {
    chipContentWidth = contentWidth;
    chipViewWidth = viewWidth;
    const nextStart = x > 2;
    if (chipCanScrollStart() !== nextStart) chipCanScrollStart.set(nextStart);
    if (contentWidth > 0 && viewWidth > 0) {
      const nextEnd = x + viewWidth < contentWidth - 2;
      if (chipCanScrollEnd() !== nextEnd) chipCanScrollEnd.set(nextEnd);
    }
  }
  function resetLibraryScroll() {
    browsePosition[props.mode] = 0;
    mainListRef?.scrollToOffset({ offset: 0, animated: false });
  }
  function scrollChipIntoView(index: number) {
    if (index < 0 || !collectionsOverflow()) return;
    const chip = mediaLayout.collectionChip;
    const stride = chip.width + chip.gap;
    const itemStart = index * stride;
    const itemEnd = itemStart + chip.width;
    const viewW = collectionViewport();
    const safeMargin = mediaLayout.fade;
    let next = collectionScrollX;
    if (itemStart < collectionScrollX + safeMargin) {
      next = Math.max(0, itemStart - safeMargin);
    } else if (itemEnd > collectionScrollX + viewW - safeMargin) {
      next = Math.max(0, itemEnd - viewW + safeMargin);
    }
    if (next !== collectionScrollX) {
      collectionScrollX = next;
      collectionScrollRef?.scrollTo({ x: next, animated: !reducedMotion() });
    }
  }
  function scrollCollections(direction: -1 | 1) {
    const chip = mediaLayout.collectionChip;
    const step = Math.max(chip.width + chip.gap, Math.floor(collectionViewport() * 0.7));
    const next = Math.max(0, collectionScrollX + direction * step);
    collectionScrollX = next;
    collectionScrollRef?.scrollTo({ x: next, animated: !reducedMotion() });
  }
  const gridMotion = contentMotion(() => props.mode === "favorites"
    ? props.mode
    : JSON.stringify([
        selectedLibraryId(),
        librarySortBy(),
        libraryUnwatchedOnly(),
        multiServerBrowseEnabled() ? selectedSmartCategory() : "all",
      ]));

  const failedLibraryServerNames = computed(() =>
    libraryServerStatuses()
      .filter((s) => s.status === "failed" || s.status === "timeout")
      .map((s) => s.sourceName)
      .join(", "),
  );

  const headerSlot = () => (
    <View style={{ width: "100%", paddingBottom: mediaLayout.gap }}>
      {props.mode === "library" ? (
        <View
          ref={(r) => {
            libraryHeaderRef = r;
          }}
          class="w-full gap-4"
        >
          {collections().length > 0 ? (
            <View class="w-full flex-row items-center gap-2">
              <Scroll
                ref={(r) => {
                  collectionScrollRef = r;
                }}
                horizontal
                scrollbar={false}
                smoothWheel
                fadingEdgeLength={{
                  start: chipCanScrollStart() ? mediaLayout.fade : 0,
                  end: collectionsOverflow() && chipCanScrollEnd() ? mediaLayout.fade : 0,
                }}
                onScroll={(e) => {
                  collectionScrollX = e.offset.x;
                  updateChipEdges(e.offset.x, e.contentSize.width, e.size.width);
                }}
                onScrollEnd={(e) => {
                  collectionScrollX = e.offset.x;
                  updateChipEdges(e.offset.x, chipContentWidth, chipViewWidth);
                }}
                style={{ flex: 1, minWidth: 0 }}
              >
                <View class="flex-row items-center pb-0.5" style={{ gap: mediaLayout.collectionChip.gap }}>
                  <Each of={collections()} key={(view) => view.id}>
                    {(view, idx) => {
                      const chip = mediaLayout.collectionChip;
                      const active = () => selectedLibraryId() === view().id;
                      return (
                        <View
                          focusable
                          accessibilityLabel={view().title}
                          onPress={() => {
                            animateLocalLayout(libraryHeaderRef);
                            resetLibraryScroll();
                            scrollChipIntoView(idx());
                            void loadLibraryFeed(view().id);
                          }}
                          hoverStyle={cardFeedback.hover}
                          activeStyle={cardFeedback.pressed}
                          focusVisibleStyle={cardFeedback.focus}
                          class={
                            active()
                              ? "rounded-md bg-card overflow-hidden border-2 border-primary shrink-0"
                              : "rounded-md bg-card overflow-hidden border border-border/70 shrink-0"
                          }
                          style={{
                            width: chip.width,
                            height: chip.height,
                            position: "relative",
                            justifyContent: "flex-end",
                            ...transition("border-color, opacity"),
                          }}
                        >
                          {view().cover ? (
                            <Image
                              src={view().cover!}
                              class="object-cover"
                              style={{
                                position: "absolute",
                                top: 0,
                                left: 0,
                                right: 0,
                                bottom: 0,
                                opacity: active() ? chip.activeOpacity : chip.inactiveOpacity,
                                ...transition("opacity"),
                              }}
                            />
                          ) : null}
                          <View
                            style={{
                              position: "absolute",
                              top: 0,
                              left: 0,
                              right: 0,
                              bottom: 0,
                              backgroundImage: active() ? chip.activeScrim : chip.scrim,
                            }}
                          />
                          <View
                            class="flex-row items-center justify-between gap-2"
                            style={{
                              paddingHorizontal: chip.insetX,
                              paddingVertical: chip.insetY,
                            }}
                          >
                            <Text
                              class={
                                active()
                                  ? "text-foreground font-semibold line-clamp-1 flex-1"
                                  : "text-foreground/85 font-medium line-clamp-1 flex-1"
                              }
                              style={{ fontSize: chip.title }}
                            >
                              {view().title}
                            </Text>
                            {active() ? (
                              <View class="size-2 rounded-full bg-primary shrink-0" />
                            ) : null}
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </Scroll>

              {collectionsOverflow() ? (
                <View class="flex-row items-center shrink-0" style={{ gap: mediaLayout.actionGap }}>
                  <Button
                    style={transition()}
                    icon="chevron-left"
                    variant="ghost"
                    size="icon-xs"
                    accessibilityLabel={t("library.left", { title: t("library.mine") })}
                    onPress={() => scrollCollections(-1)}
                  />
                  <Button
                    style={transition()}
                    icon="chevron-right"
                    variant="ghost"
                    size="icon-xs"
                    accessibilityLabel={t("library.right", { title: t("library.mine") })}
                    onPress={() => scrollCollections(1)}
                  />
                </View>
              ) : null}
            </View>
          ) : null}

          {multiServerBrowseEnabled() ? (
            <View class="w-full flex-row flex-wrap items-center gap-2">
              <Each of={smartCategoryOptions()} key={(o) => o.value}>
                {(option) => (
                  <Button
                    style={transition()}
                    label={option().label}
                    size="sm"
                    variant={selectedSmartCategory() === option().value ? "default" : "outline"}
                    onPress={() => {
                      selectedSmartCategory.set(option().value);
                      resetLibraryScroll();
                    }}
                  />
                )}
              </Each>
            </View>
          ) : null}

          <View class="w-full flex-row flex-wrap items-center justify-between gap-4">
            <View class="flex-row items-baseline gap-3 min-w-0">
              <Text class="text-foreground font-semibold text-xl line-clamp-1">
                {activeCollection()?.title ?? t("common.library")}
              </Text>
              {libraryTotalCount() !== undefined ? (
                <Text class="text-muted-foreground text-xs shrink-0">
                  {t(libraryTotalCount() === 1 ? "library.one" : "library.many", { count: libraryTotalCount()! })}
                </Text>
              ) : null}
            </View>

            <View class="flex-row items-center gap-4 shrink-0">
              <View class="flex-row items-center gap-2 shrink-0">
                <Text class="text-muted-foreground text-xs">
                  {t("library.unplayed")}
                </Text>
                <Switch
                  checked={libraryUnwatchedOnly()}
                  size="sm"
                  accessibilityLabel={t("library.filter")}
                  onCheckedChange={(e) => {
                    libraryUnwatchedOnly.set(e.checked);
                    resetLibraryScroll();
                    void loadLibraryFeed();
                  }}
                />
              </View>

              <View class="w-36 shrink-0">
                <Select
                  items={sortOptions()}
                  value={librarySortBy()}
                  size="sm"
                  accessibilityLabel={t("library.order")}
                  onValueChange={(e) => {
                    if (e.value) {
                      librarySortBy.set(e.value as LibrarySortKey);
                      resetLibraryScroll();
                      void loadLibraryFeed();
                    }
                  }}
                />
              </View>
            </View>
          </View>
          <Separator />
          {multiServerBrowseEnabled() && failedLibraryServerNames().length > 0 ? (
            <View class="rounded-md border border-border bg-card px-4 py-2.5 flex-row items-center justify-between gap-3">
              <Text class="text-muted-foreground text-xs flex-1 min-w-0 line-clamp-1">
                {t("library.partialServersFailed", {
                  servers: failedLibraryServerNames(),
                })}
              </Text>
              <Button
                style={transition()}
                label={t("library.retryFailedServers")}
                variant="outline"
                size="sm"
                onPress={() => void retryFailedLibraryServers()}
              />
            </View>
          ) : null}
        </View>
      ) : (
        <View class="w-full gap-3">
          <View class="flex-row items-baseline gap-3">
            <Text class="text-foreground font-semibold text-xl">
              {t("library.favorites")}
            </Text>
            {items().length > 0 ? (
              <Text class="text-muted-foreground text-xs">
                {t(items().length === 1 ? "library.one" : "library.many", { count: items().length })}
              </Text>
            ) : null}
          </View>
          <Separator />
        </View>
      )}
    </View>
  );

  const emptySlot = () => (
    showingSkeleton() ? (
      <PosterGridSkeleton tileWidth={tileWidth()} />
    ) : page().status === "idle" ? (
      <View class="py-16" style={{ alignItems: "center", gap: uiLayout.emptyState.gap }}>
        <Text class="text-foreground font-medium" style={{ fontSize: uiLayout.emptyState.titleSize }}>
          {props.mode === "favorites" ? t("library.noFavorites") : t("library.noMatches")}
        </Text>
        <Text class="text-muted-foreground" style={{ fontSize: uiLayout.emptyState.hintSize }}>
          {props.mode === "favorites"
            ? t("library.favoriteHint")
            : t("library.filterHint")}
        </Text>
      </View>
    ) : <View />
  );

  const footerSlot = () => (
    <View style={{ width: "100%", paddingTop: mediaLayout.gap }}>
      {page().status === "loading" ? (
        <View class="py-2" style={{ alignItems: "center" }}>
          <Text class="text-muted-foreground text-xs">{t("library.loading")}</Text>
        </View>
      ) : page().status === "failed" ? (
        <View style={{ alignItems: "center" }}>
          <Button
            style={transition()}
            label={t("library.retry")}
            variant="outline"
            onPress={() => void loadMore(props.mode)}
          />
        </View>
      ) : page().cursor ? (
        <View style={{ alignItems: "center" }}>
          <Button
            style={transition()}
            label={t("library.more")}
            variant="ghost"
            size="sm"
            onPress={() => void loadMore(props.mode)}
          />
        </View>
      ) : null}
    </View>
  );

  return (
    <List
      ref={(r) => {
        mainListRef = r;
        if (r && browsePosition[props.mode] > 0) {
          r.scrollToOffset({ offset: browsePosition[props.mode], animated: false });
        }
      }}
      each={visibleItems()}
      keyExtractor={(item, idx) =>
        item.sourceRef ? `${sourceItemKey(item.sourceRef)}:${idx}` : `${item.id}:${idx}`
      }
      numColumns={columns()}
      estimatedItemSize={estimatedRowHeight()}
      class="flex-1 bg-background"
      style={{ flex: 1, ...gridMotion }}
      contentClass="pt-24 pb-6 bg-background"
      contentStyle={{ paddingHorizontal: mediaLayout.gutter, gap: mediaLayout.gap }}
      smoothWheel
      scrollValue={props.scrollY}
      onScrollEnd={(e) => {
        browsePosition[props.mode] = e.offset.y;
      }}
      onLoadMore={() => {
        const p = page();
        if (p.status === "idle" && p.cursor) {
          void loadMore(props.mode);
        }
      }}
      loadMoreThreshold={0.8}
      onPrefetch={({ first, last }) => {
        const list = visibleItems();
        for (let i = first; i <= last && i < list.length; i++) {
          const url = list[i]?.image("portrait");
          if (url) void Image.prefetch(url);
        }
      }}
      header={headerSlot}
      empty={emptySlot}
      footer={footerSlot}
    >
      {(item) => (
        <PosterContextMenu
          item={item}
          section={props.mode}
          onOpenDetail={props.onOpenDetail}
          onPlayItem={props.onPlayItem}
        >
          <PosterTile
            item={item}
            width={tileWidth}
            route={props.mode}
            section={props.mode}
            pairPoster={() => !duplicateIds().has(item().id)}
            restorePoster={props.restorePoster}
            onOpen={props.onOpenDetail}
          />
        </PosterContextMenu>
      )}
    </List>
  );
}
