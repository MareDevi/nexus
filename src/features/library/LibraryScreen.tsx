import { cardFeedback, contentMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { mediaLayout, gridCardWidth, posterHeight } from "../../theme/media";
import { Image, Scroll, Text, View, windowSize } from "nsh";
import { Button, Select, Separator, Skeleton, Switch } from "nsh-shadcn";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { duplicateItemIds } from "../../components/media/posterMotion";
import type { LibrarySortKey } from "../../sources/catalog";
import { collections, favoriteCards, libraryCards } from "../media/catalog";
import {
  browsePosition,
  librarySortBy,
  libraryTotalCount,
  libraryUnwatchedOnly,
  loadLibraryFeed,
  loadMore,
  pages,
  selectedLibraryId,
  showLibrarySkeleton,
} from "../media/store";

export interface LibraryScreenProps extends PosterNavigation {
  mode: "library" | "favorites";
}

const sortOptions = () => [
  { value: "DateCreated", title: t("library.date") },
  { value: "CommunityRating", title: t("library.rating") },
  { value: "ProductionYear", title: t("library.year") },
  { value: "SortName", title: t("library.name") },
];

export function LibraryScreen(props: LibraryScreenProps) {
  const page = () => pages[props.mode]();
  const items = () => (props.mode === "favorites" ? favoriteCards() : libraryCards());

  const tileWidth = () => gridCardWidth(windowSize().width);
  const activeCollection = () =>
    collections().find((view) => view.id === selectedLibraryId()) ?? collections()[0];
  const gridMotion = contentMotion(() => props.mode === "favorites"
    ? props.mode
    : JSON.stringify([selectedLibraryId(), librarySortBy(), libraryUnwatchedOnly()]));
  const gridStyle = {
    ...gridMotion,
    width: "100%", flexDirection: "row", flexWrap: "wrap", gap: mediaLayout.gap,
  } as const;

  return (
    <Scroll
      style={{ flex: 1 }}
      contentStyle={{ width: "100%" }}
      smoothWheel
      contentOffset={{ y: browsePosition[props.mode] }}
      onScroll={e => { browsePosition[props.mode] = e.offset.y; }}
    >
      <View
        class="py-6 bg-background"
        style={{ width: "100%", paddingHorizontal: mediaLayout.gutter, gap: mediaLayout.gap }}
      >
        {props.mode === "library" ? (
          <View class="w-full gap-4">
            {collections().length > 0 ? (
              <Scroll
                horizontal
                scrollbar={false}
                smoothWheel
                fadingEdgeLength={{ end: mediaLayout.fade }}
              >
                <View class="flex-row items-center pb-0.5" style={{ gap: mediaLayout.collectionChip.gap }}>
                  {collections().map((view) => {
                    const chip = mediaLayout.collectionChip;
                    const active = () => selectedLibraryId() === view.id;
                    return (
                      <View
                        focusable
                        accessibilityLabel={view.title}
                        onPress={() => void loadLibraryFeed(view.id)}
                        hoverStyle={cardFeedback.hover}
                        activeStyle={cardFeedback.pressed}
                        focusVisibleStyle={cardFeedback.focus}
                        class={
                          active()
                            ? "rounded-lg bg-card overflow-hidden border-2 border-primary shrink-0"
                            : "rounded-lg bg-card overflow-hidden border border-border/70 shrink-0"
                        }
                        style={{
                          width: chip.width,
                          height: chip.height,
                          position: "relative",
                          justifyContent: "flex-end",
                          ...transition("border-color, opacity"),
                        }}
                      >
                        {view.cover ? (
                          <Image
                            src={view.cover}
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
                          style={{
                            paddingHorizontal: chip.insetX,
                            paddingVertical: chip.insetY,
                          }}
                        >
                          <Text
                            class={
                              active()
                                ? "text-foreground font-semibold line-clamp-1"
                                : "text-foreground/85 font-medium line-clamp-1"
                            }
                            style={{ fontSize: chip.title }}
                          >
                            {view.title}
                          </Text>
                        </View>
                      </View>
                    );
                  })}
                </View>
              </Scroll>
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
                        void loadLibraryFeed();
                      }
                    }}
                  />
                </View>
              </View>
            </View>
            <Separator />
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

        {props.mode === "library" && showLibrarySkeleton() ? (
          <View style={gridStyle}>
            {Array.from({ length: 6 }, () => (
              <Skeleton style={{ width: tileWidth(), height: posterHeight(tileWidth()) }} />
            ))}
          </View>
        ) : !items().length && page().status === "idle" ? (
          <View class="py-16" style={{ alignItems: "center", gap: 6 }}>
            <Text class="text-foreground font-medium" style={{ fontSize: 15 }}>
              {props.mode === "favorites" ? t("library.noFavorites") : t("library.noMatches")}
            </Text>
            <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
              {props.mode === "favorites"
                ? t("library.favoriteHint")
                : t("library.filterHint")}
            </Text>
          </View>
        ) : (
          <View style={gridStyle}>
            {(() => {
              const list = items();
              const duplicates = duplicateItemIds(list);
              return list.map((item) => (
                <PosterTile
                  item={item}
                  width={tileWidth()}
                  route={props.mode}
                  section={props.mode}
                  pairPoster={!duplicates.has(item.id)}
                  restorePoster={props.restorePoster}
                  onOpen={props.onOpenDetail}
                />
              ));
            })()}
          </View>
        )}
        {page().cursor || page().status !== "idle" ? (
          <View style={{ alignItems: "center" }}>
            <Button
              style={transition()}
              label={page().status === "failed" ? t("library.retry")
                : page().status === "loading" ? t("library.loading") : t("library.more")}
              variant="outline"
              disabled={page().status === "loading"}
              onPress={() => void loadMore(props.mode)}
            />
          </View>
        ) : null}
      </View>
    </Scroll>
  );
}
