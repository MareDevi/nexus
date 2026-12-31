import {
  animateLocalLayout,
  cardFeedback,
  heroBackdropMask,
  heroDotFillStyle,
  heroDotStyle,
  heroDotTrackStyle,
  heroMotion,
  reducedMotion,
  scrollHeroMotion,
  transition,
} from "../../theme/motion";
import { heroBannerHeight, notifyPageScroll, uiLayout } from "../../theme/layout";
import { t } from "nsh/i18n";
import { mediaLayout } from "../../theme/media";
import { Image, Scroll, Text, View, cleanup, createAnimatedValue, effect, lifecycle, signal, windowSize, type AnimatedValue, type ViewRef } from "nsh";
import { createHeroCarouselController } from "./heroCarousel";
import { Button, PopoverContent, Switch } from "nsh-shadcn";
import { AmbientGlow } from "../../components/AmbientGlow";
import { HomeSkeleton } from "../../components/media/MediaSkeletons";
import { MotionPopover } from "../../components/MotionPopover";
import {
  activeHiddenHomeLibraryIds,
  multiServerBrowseEnabled,
  setHomeLibraryVisible,
  showAllHomeLibraries,
} from "../../lib/config";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { MediaTitleLogo } from "../../components/media/MediaTitleLogo";
import { PosterContextMenu } from "../../components/media/PosterContextMenu";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { duplicateItemIds } from "../../components/media/posterMotion";
import type { MediaCard, SourceIdentity } from "../../sources/catalog";
import { collections, homeSmartShelves, shelves, latestCards, resumeCards, nextUpCards } from "../media/catalog";
import type { SmartCategory } from "../media/classification";
import {
  browsePosition,
  homeServerStatuses,
  homeShelves,
  loadHomeFeed,
  retryFailedHomeServers,
  showHomeSkeleton,
} from "../media/store";
import { formatPlaybackClock } from "../player/store";

function runtimeLabel(seconds?: number): string {
  if (!seconds) return "";
  const total = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (!hours) return t("library.minutes", { minutes });
  return minutes ? t("library.duration", { hours, minutes }) : t("library.hours", { hours });
}

export interface HomeScreenProps extends PosterNavigation {
  scrollY?: AnimatedValue;
  onSelectLibrary: (libraryId?: string) => void;
  onSelectSmartCategory?: (category: SmartCategory) => void;
  onPlayItem: (id: string, targetSource?: SourceIdentity) => void;
  onScrolledChange?: (scrolled: boolean) => void;
}

const smartCategoryTitleKey = {
  anime: "library.categoryAnime",
  movies: "library.categoryMovies",
  series: "library.categorySeries",
  animation: "library.categoryAnimation",
  variety: "library.categoryVariety",
  "movie-cn": "library.categoryMovieCn",
  "movie-jp-kr": "library.categoryMovieJpKr",
  "movie-western": "library.categoryMovieWestern",
} as const satisfies Record<SmartCategory, string>;

export function HomeScreen(props: HomeScreenProps) {
  const heroIndex = signal(browsePosition.hero);
  const heroDirection = signal<-1 | 0 | 1>(0);
  const manageShelvesOpen = signal(false);
  let shelvesContainerRef: ViewRef | null = null;

  function handleToggleHomeShelf(libraryId: string, visible: boolean) {
    animateLocalLayout(shelvesContainerRef);
    setHomeLibraryVisible(libraryId, visible);
    if (visible && !homeShelves().some((s) => s.view.Id === libraryId)) {
      void loadHomeFeed(true);
    }
  }
  function selectHero(index: number, direction: -1 | 0 | 1 = 0) {
    heroDirection.set(direction);
    browsePosition.hero = index;
    heroIndex.set(index);
    carousel.reset();
  }

  function shelfPosition(key: string) {
    return {
      initialX: browsePosition.shelves.get(key),
      onOffset: (x: number) => browsePosition.shelves.set(key, x),
    };
  }

  function portraitRow(section: string, items: MediaCard[]) {
    const duplicates = duplicateItemIds(items);
    return items.map(item => (
      <PosterContextMenu
        item={item}
        section={section}
        onOpenDetail={props.onOpenDetail}
        onPlayItem={props.onPlayItem}
      >
        <PosterTile
          item={item}
          route="home"
          section={section}
          pairPoster={!duplicates.has(item.id)}
          restorePoster={props.restorePoster}
          onOpen={props.onOpenDetail}
        />
      </PosterContextMenu>
    ));
  }

  const heroHeight = () => heroBannerHeight(windowSize().height);

  const featuredItems = (): MediaCard[] => {
    const pool = [...resumeCards(), ...latestCards()];
    const seen = new Set<string>();
    const unique: MediaCard[] = [];
    for (const item of pool) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      unique.push(item);
      if (unique.length >= 5) break;
    }
    return unique;
  };

  const carousel = createHeroCarouselController({
    onAdvance: () => {
      const list = featuredItems();
      if (list.length <= 1) return;
      heroDirection.set(1);
      const next = (heroIndex() + 1) % list.length;
      browsePosition.hero = next;
      heroIndex.set(next);
    },
  });

  const heroScrollY = signal(browsePosition.home);

  effect(() => {
    carousel.setItemCount(featuredItems().length);
  });
  effect(() => {
    carousel.setFocused(lifecycle() === "active");
  });
  effect(() => {
    carousel.setScrolledAway(heroScrollY() > heroHeight() * uiLayout.heroBanner.scrollPauseRatio);
  });
  effect(() => {
    if (showHomeSkeleton() || !activeHero()) {
      carousel.setHovered(false);
    }
  });
  const stopCarousel = carousel.start();
  cleanup(stopCarousel);

  const activeHero = () => {
    const list = featuredItems();
    if (list.length === 0) return null;
    return list[heroIndex() % list.length] ?? list[0];
  };

  const scrollY = props.scrollY ?? createAnimatedValue(browsePosition.home);
  const heroScroll = scrollHeroMotion(scrollY, heroHeight);

  const heroAnim = heroMotion(
    () => activeHero()?.id,
    () => activeHero()?.image("hero") ?? null,
    heroDirection,
  );

  return (
    <Scroll
      style={{ flex: 1 }}
      contentStyle={{ width: "100%" }}
      smoothWheel
      scrollValue={scrollY}
      contentOffset={{ y: browsePosition.home }}
      onScroll={e => {
        browsePosition.home = e.offset.y;
        heroScrollY.set(e.offset.y);
        notifyPageScroll();
        props.onScrolledChange?.(e.offset.y > uiLayout.scrollThreshold);
      }}
    >
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showHomeSkeleton() ? (
          <HomeSkeleton />
        ) : (
          <View
            ref={(r) => {
              shelvesContainerRef = r;
            }}
            class="w-full gap-8"
          >
            {activeHero() ? (
              (() => {
                const item = activeHero()!;
                const list = featuredItems();
                const backdropUrl = item.image("hero");
                const resumePos = item.resumeSeconds;
                const metaParts: string[] = [];
                if (item.rating) metaParts.push(`★ ${item.rating.toFixed(1)}`);
                if (item.year) metaParts.push(String(item.year));
                const runtime = runtimeLabel(item.durationSeconds);
                if (runtime) metaParts.push(runtime);
                if (item.genres && item.genres.length > 0) {
                  metaParts.push(item.genres.slice(0, 3).join(" / "));
                }

                return (
                  <View
                    class="bg-background"
                    onMouseEnter={() => carousel.setHovered(true)}
                    onMouseLeave={() => carousel.setHovered(false)}
                    style={{
                      width: "100%",
                      height: heroHeight(),
                      position: "relative",
                      justifyContent: "flex-end",
                      overflow: "hidden",
                    }}
                  >
                    <View
                      class="inset-0"
                      style={{
                        position: "absolute",
                        pointerEvents: "none",
                        ...(reducedMotion()
                          ? {}
                          : {
                              opacity: heroScroll.backdropOpacity,
                              transform: [
                                { translateY: heroScroll.backdropTranslateY },
                                { scale: heroScroll.backdropScale },
                              ],
                            }),
                      }}
                    >
                      {heroAnim.outgoingBackdrop() ? (
                        <Image
                          src={heroAnim.outgoingBackdrop()!}
                          class="object-cover"
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            right: 0,
                            bottom: 0,
                            ...heroAnim.outgoingBackgroundStyle(),
                            maskImage: heroBackdropMask,
                          }}
                        />
                      ) : null}

                      {backdropUrl ? (
                        <Image
                          src={backdropUrl}
                          class="object-cover"
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            right: 0,
                            bottom: 0,
                            ...heroAnim.backgroundStyle(),
                            maskImage: heroBackdropMask,
                          }}
                        />
                      ) : null}
                    </View>

                    <AmbientGlow />

                    <View
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundImage:
                          "linear-gradient(to right, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.2) 55%, rgba(0,0,0,0) 100%)",
                        maskImage:
                          "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.8) 65%, rgba(0,0,0,0) 100%)",
                      }}
                    />

                    <View
                      class="px-8 pb-12"
                      style={{
                        width: "100%",
                        flexDirection: "row",
                        alignItems: "flex-end",
                        justifyContent: "space-between",
                        gap: 24,
                      }}
                    >
                      <View style={{ maxWidth: 680, ...heroAnim.foregroundStyle() }} class="gap-3">
                        {metaParts.length > 0 ? (
                          <Text class="text-foreground/85 tabular-nums" style={{ fontSize: 13 }}>
                            {metaParts.join("  ·  ")}
                          </Text>
                        ) : null}
                        <MediaTitleLogo
                          variant="hero"
                          logoUrl={item.image("logo")}
                          title={item.series ? `${item.series} · ${item.title}` : item.title}
                          subtitle={item.series ? item.title : undefined}
                        />
                        {item.overview ? (
                          <Text
                            class="text-foreground/80 line-clamp-2"
                            style={{ fontSize: 14, lineHeight: 22 }}
                          >
                            {item.overview}
                          </Text>
                        ) : null}

                        <View class="flex-row items-center gap-3 mt-2">
                          <Button
                            style={transition()}
                            label={
                              resumePos && resumePos > 0
                                ? t("library.resumeAt", { time: formatPlaybackClock(resumePos) })
                                : t("library.play")
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(item.id, item.sourceRef)}
                          />
                          <Button
                            style={transition()}
                            label={t("library.details")}
                            icon="info"
                            variant="secondary"
                            onPress={() =>
                              props.onOpenDetail(
                                item.id,
                                undefined,
                                undefined,
                                undefined,
                                item.sourceRef,
                                item.mergedSources,
                              )
                            }
                          />
                        </View>
                      </View>

                      {list.length > 1 ? (
                        <View class="flex-row items-center gap-2">
                          <Button
                            style={transition()}
                            icon="chevron-left"
                            variant="ghost"
                            size="icon-sm"
                            accessibilityLabel={t("library.prev")}
                            onPress={() =>
                              selectHero((heroIndex() - 1 + list.length) % list.length, -1)
                            }
                          />
                          <View class="flex-row items-center gap-1.5">
                            {list.map((heroEntry, idx) => {
                              const currentIdx = heroIndex() % list.length;
                              const active = idx === currentIdx;
                              return active ? (
                                <View
                                  focusable
                                  accessibilityLabel={heroEntry.title}
                                  class="bg-foreground/30"
                                  style={heroDotTrackStyle(true)}
                                  onPress={() => carousel.reset()}
                                >
                                  <View
                                    class="bg-foreground"
                                    style={heroDotFillStyle(carousel.progress())}
                                  />
                                </View>
                              ) : (
                                <View
                                  focusable
                                  accessibilityLabel={heroEntry.title}
                                  class="bg-foreground"
                                  style={heroDotStyle(false)}
                                  onPress={() => selectHero(idx, idx > currentIdx ? 1 : -1)}
                                />
                              );
                            })}
                          </View>
                          <Text class="text-foreground/75 text-xs tabular-nums">
                            {(heroIndex() % list.length) + 1} / {list.length}
                          </Text>
                          <Button
                            style={transition()}
                            icon="chevron-right"
                            variant="ghost"
                            size="icon-sm"
                            accessibilityLabel={t("library.next")}
                            onPress={() => selectHero((heroIndex() + 1) % list.length, 1)}
                          />
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })()
            ) : (
              <View class="px-8 pt-24 pb-12" style={{ gap: 8 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 22 }}>
                  {t("library.ready")}
                </Text>
                <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                  {t("library.empty")}
                </Text>
              </View>
            )}

            {multiServerBrowseEnabled() &&
            homeServerStatuses().some((s) => s.status === "failed" || s.status === "timeout") ? (
              <View class="px-8">
                <View class="rounded-md border border-border bg-card px-4 py-2.5 flex-row items-center justify-between gap-3">
                  <Text class="text-muted-foreground text-xs flex-1 min-w-0 line-clamp-1">
                    {t("library.partialServersFailed", {
                      servers: homeServerStatuses()
                        .filter((s) => s.status === "failed" || s.status === "timeout")
                        .map((s) => s.sourceName)
                        .join(", "),
                    })}
                  </Text>
                  <Button
                    style={transition()}
                    label={t("library.retryFailedServers")}
                    variant="outline"
                    size="sm"
                    onPress={() => void retryFailedHomeServers()}
                  />
                </View>
              </View>
            ) : null}

            {resumeCards().length > 0 ? (
              <HorizontalShelf {...shelfPosition("resume")} title={t("library.resume")} cardWidth={mediaLayout.poster.landscape}>
                {resumeCards().map((item) => (
                  <PosterContextMenu
                    item={item}
                    section="resume"
                    showRemoveFromResume
                    onOpenDetail={props.onOpenDetail}
                    onPlayItem={props.onPlayItem}
                  >
                    <PosterTile
                      item={item}
                      variant="landscape"
                      section="resume"
                      restorePoster={props.restorePoster}
                      onOpen={props.onOpenDetail}
                    />
                  </PosterContextMenu>
                ))}
              </HorizontalShelf>
            ) : null}

            {nextUpCards().length > 0 ? (
              <HorizontalShelf {...shelfPosition("nextUp")} title={t("library.nextUp")} cardWidth={mediaLayout.poster.landscape}>
                {nextUpCards().map((item) => (
                  <PosterContextMenu
                    item={item}
                    section="nextUp"
                    onOpenDetail={props.onOpenDetail}
                    onPlayItem={props.onPlayItem}
                  >
                    <PosterTile
                      item={item}
                      variant="landscape"
                      section="nextUp"
                      restorePoster={props.restorePoster}
                      onOpen={props.onOpenDetail}
                    />
                  </PosterContextMenu>
                ))}
              </HorizontalShelf>
            ) : null}

            {collections().length > 0 ? (
              <HorizontalShelf
                {...shelfPosition("mine")}
                title={t("library.mine")}
                cardWidth={mediaLayout.poster.library}
                action={
                  <MotionPopover
                    open={manageShelvesOpen()}
                    onOpenChange={(e) => manageShelvesOpen.set(e.open)}
                    placement="bottom"
                    align="end"
                    offset={uiLayout.homeManagePopover.offset}
                    trigger={
                      <Button
                        style={transition()}
                        label={t("library.manageHomeShelves")}
                        icon="settings-2"
                        variant="ghost"
                        size="sm"
                        onPress={() => manageShelvesOpen.set(!manageShelvesOpen())}
                      />
                    }
                  >
                    <PopoverContent class="p-3" style={{ width: uiLayout.homeManagePopover.width }}>
                      <View class="gap-2.5">
                        <View class="flex-row items-center justify-between gap-2">
                          <Text class="text-foreground font-semibold text-xs">
                            {t("library.homeShelvesTitle")}
                          </Text>
                          {activeHiddenHomeLibraryIds().size > 0 ? (
                            <Button
                              label={t("library.showAllShelves")}
                              variant="ghost"
                              size="sm"
                              onPress={() => {
                                animateLocalLayout(shelvesContainerRef);
                                showAllHomeLibraries();
                                void loadHomeFeed(true);
                              }}
                            />
                          ) : null}
                        </View>
                        <Text class="text-muted-foreground text-xs">{t("library.homeShelvesHint")}</Text>
                        <Scroll style={{ maxHeight: uiLayout.homeManagePopover.maxListHeight }} smoothWheel>
                          <View class="gap-2">
                            {collections().map((view) => {
                              const visible = () => !activeHiddenHomeLibraryIds().has(view.id);
                              return (
                                <View class="flex-row items-center justify-between gap-2 py-0.5">
                                  <Text class="text-foreground text-xs flex-1 min-w-0 line-clamp-1">
                                    {view.title}
                                  </Text>
                                  <Switch
                                    checked={visible()}
                                    size="sm"
                                    accessibilityLabel={view.title}
                                    onCheckedChange={(e) => handleToggleHomeShelf(view.id, e.checked)}
                                  />
                                </View>
                              );
                            })}
                          </View>
                        </Scroll>
                      </View>
                    </PopoverContent>
                  </MotionPopover>
                }
              >
                {collections().map((view) => {
                  const coverUrl = view.cover;
                  return (
                    <View
                      focusable
                      accessibilityLabel={view.title}
                      hoverStyle={cardFeedback.hover}
                      activeStyle={cardFeedback.pressed}
                      focusVisibleStyle={cardFeedback.focus}
                      onPress={() => props.onSelectLibrary(view.id)}
                      style={{ width: mediaLayout.poster.library, gap: 8, ...transition("opacity") }}
                    >
                      <View
                        class="rounded-md bg-card overflow-hidden"
                        style={{ width: mediaLayout.poster.library, height: 158, position: "relative" }}
                      >
                        {coverUrl ? (
                          <Image
                            src={coverUrl}
                            class="object-cover"
                            style={{ width: mediaLayout.poster.library, height: 158 }}
                          />
                        ) : (
                          <View
                            style={{
                              flex: 1,
                              alignItems: "center",
                              justifyContent: "center",
                              padding: 16,
                            }}
                          >
                            <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                              {view.title}
                            </Text>
                          </View>
                        )}
                      </View>
                      <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: 13 }}>
                        {view.title}
                      </Text>
                    </View>
                  );
                })}
              </HorizontalShelf>
            ) : null}

            {shelves().length > 0 ? (
              shelves().map((shelf) => (
                <HorizontalShelf
                  {...shelfPosition("view:" + shelf.view.id)}
                  title={t("library.latest", { name: shelf.view.title })}
                  action={
                    <Button
                      style={transition()}
                      label={t("library.all")}
                      variant="ghost"
                      size="sm"
                      onPress={() => props.onSelectLibrary(shelf.view.id)}
                    />
                  }
                >
                  {portraitRow("view:" + shelf.view.id, shelf.items)}
                </HorizontalShelf>
              ))
            ) : latestCards().length > 0 ? (
              <HorizontalShelf
                {...shelfPosition("recent")}
                title={t("library.recent")}
                action={
                  <Button
                    style={transition()}
                    label={t("library.browse")}
                    variant="ghost"
                    size="sm"
                    onPress={() => props.onSelectLibrary()}
                  />
                }
              >
                {portraitRow("recent", latestCards())}
              </HorizontalShelf>
            ) : null}

            {multiServerBrowseEnabled() && homeSmartShelves().length > 0
              ? homeSmartShelves().map((shelf) => (
                  <HorizontalShelf
                    {...shelfPosition("smart:" + shelf.category)}
                    title={t(smartCategoryTitleKey[shelf.category])}
                    action={
                      <Button
                        style={transition()}
                        label={t("library.all")}
                        variant="ghost"
                        size="sm"
                        onPress={() => props.onSelectSmartCategory?.(shelf.category)}
                      />
                    }
                  >
                    {portraitRow("smart:" + shelf.category, shelf.items)}
                  </HorizontalShelf>
                ))
              : null}
          </View>
        )}
      </View>
    </Scroll>
  );
}
