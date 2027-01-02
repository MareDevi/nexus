import {
  animateLocalLayout,
  cardFeedback,
  heroBackdropMask,
  heroDotFillAnimatedStyle,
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
import { batch, cleanup, computed, createAnimatedValue, effect, Image, lifecycle, Scroll, signal, Text, View, windowSize, type AnimatedValue, type ViewRef } from "nsh";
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
import { sourceItemKey, type MediaCard, type SourceIdentity } from "../../sources/catalog";
import { collections, homeSmartShelves, shelves, latestCards, resumeCards, nextUpCards } from "../media/catalog";
import type { SmartCategory } from "../media/classification";
import {
  browsePosition,
  homeColumnErrors,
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

function cardKey(item: MediaCard, idx: number): string {
  return item.sourceRef ? `${sourceItemKey(item.sourceRef)}:${idx}` : `${item.id}:${idx}`;
}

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
    batch(() => {
      heroDirection.set(direction);
      browsePosition.hero = index;
      heroIndex.set(index);
    });
    carousel.reset();
  }

  function shelfPosition(key: string) {
    return {
      initialX: browsePosition.shelves.get(key),
      onOffset: (x: number) => browsePosition.shelves.set(key, x),
    };
  }

  function portraitRow(section: string, items: () => MediaCard[]) {
    const duplicates = computed(() => duplicateItemIds(items()));
    return (
      <Each of={items()} key={cardKey}>
        {(item) => (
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
              pairPoster={() => !duplicates().has(item().id)}
              restorePoster={props.restorePoster}
              onOpen={props.onOpenDetail}
            />
          </PosterContextMenu>
        )}
      </Each>
    );
  }

  const heroHeight = computed(() => heroBannerHeight(windowSize().height));

  const featuredItems = computed<MediaCard[]>(() => {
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
  });

  const carousel = createHeroCarouselController({
    onAdvance: () => {
      const list = featuredItems();
      if (list.length <= 1) return;
      batch(() => {
        heroDirection.set(1);
        const next = (heroIndex() + 1) % list.length;
        browsePosition.hero = next;
        heroIndex.set(next);
      });
    },
  });

  const activeHero = computed(() => {
    const list = featuredItems();
    if (list.length === 0) return null;
    return list[heroIndex() % list.length] ?? list[0] ?? null;
  });

  const heroMetaText = computed(() => {
    const item = activeHero();
    if (!item) return "";
    const metaParts: string[] = [];
    if (item.rating) metaParts.push(`★ ${item.rating.toFixed(1)}`);
    if (item.year) metaParts.push(String(item.year));
    const runtime = runtimeLabel(item.durationSeconds);
    if (runtime) metaParts.push(runtime);
    if (item.genres && item.genres.length > 0) {
      metaParts.push(item.genres.slice(0, 3).join(" / "));
    }
    return metaParts.join("  ·  ");
  });

  const failedHomeServerNames = computed(() =>
    Array.from(
      new Set([
        ...homeServerStatuses()
          .filter((s) => s.status === "failed" || s.status === "timeout")
          .map((s) => s.sourceName),
        ...homeColumnErrors().map((entry) => entry.sourceName),
      ]),
    ).join(", "),
  );

  effect(() => {
    carousel.setItemCount(featuredItems().length);
  });
  effect(() => {
    carousel.setFocused(lifecycle() === "active");
  });
  effect(() => {
    if (showHomeSkeleton() || !activeHero()) {
      carousel.setHovered(false);
    }
  });
  carousel.setScrolledAway(browsePosition.home > heroHeight() * uiLayout.heroBanner.scrollPauseRatio);
  const stopCarousel = carousel.start();
  cleanup(stopCarousel);

  let lastNavScrolled = browsePosition.home > uiLayout.scrollThreshold;
  let lastHeroScrolledAway = browsePosition.home > heroHeight() * uiLayout.heroBanner.scrollPauseRatio;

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
        notifyPageScroll();
        const scrolledAway = e.offset.y > heroHeight() * uiLayout.heroBanner.scrollPauseRatio;
        if (scrolledAway !== lastHeroScrolledAway) {
          lastHeroScrolledAway = scrolledAway;
          carousel.setScrolledAway(scrolledAway);
        }
        const navScrolled = e.offset.y > uiLayout.scrollThreshold;
        if (navScrolled !== lastNavScrolled) {
          lastNavScrolled = navScrolled;
          props.onScrolledChange?.(navScrolled);
        }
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
            <If
              when={Boolean(activeHero())}
              else={
                <View class="px-8 pt-24 pb-12" style={{ gap: uiLayout.emptyState.homeGap }}>
                  <Text class="text-foreground font-semibold" style={{ fontSize: uiLayout.emptyState.homeTitleSize }}>
                    {t("library.ready")}
                  </Text>
                  <Text class="text-muted-foreground" style={{ fontSize: uiLayout.emptyState.hintSize }}>
                    {t("library.empty")}
                  </Text>
                </View>
              }
            >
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

                  {activeHero()?.image("hero") ? (
                    <Image
                      src={activeHero()!.image("hero")!}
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
                    backgroundImage: uiLayout.heroScrim.homeBg,
                    maskImage: uiLayout.heroScrim.mask,
                  }}
                />

                <View
                  class="px-8 pb-12"
                  style={{
                    width: "100%",
                    flexDirection: "row",
                    alignItems: "flex-end",
                    justifyContent: "space-between",
                    gap: uiLayout.heroScrim.rowGap,
                  }}
                >
                  <View style={{ maxWidth: uiLayout.heroScrim.contentMaxWidth, ...heroAnim.foregroundStyle() }} class="gap-3">
                    {heroMetaText() ? (
                      <Text class="text-foreground/85 tabular-nums" style={{ fontSize: uiLayout.heroScrim.metaSize }}>
                        {heroMetaText()}
                      </Text>
                    ) : null}
                    <MediaTitleLogo
                      variant="hero"
                      logoUrl={activeHero()?.image("logo") ?? null}
                      title={
                        activeHero()?.series
                          ? `${activeHero()!.series} · ${activeHero()!.title}`
                          : (activeHero()?.title ?? "")
                      }
                      subtitle={activeHero()?.series ? activeHero()!.title : undefined}
                    />
                    {activeHero()?.overview ? (
                      <Text
                        class="text-foreground/80 line-clamp-2"
                        style={{ fontSize: uiLayout.heroScrim.overviewSize, lineHeight: uiLayout.heroScrim.overviewLineHeight }}
                      >
                        {activeHero()!.overview}
                      </Text>
                    ) : null}

                    <View class="flex-row items-center gap-3 mt-2">
                      <Button
                        style={transition()}
                        label={
                          activeHero()?.resumeSeconds && activeHero()!.resumeSeconds! > 0
                            ? t("library.resumeAt", { time: formatPlaybackClock(activeHero()!.resumeSeconds!) })
                            : t("library.play")
                        }
                        variant="default"
                        onPress={() => {
                          const item = activeHero();
                          if (item) props.onPlayItem(item.id, item.sourceRef);
                        }}
                      />
                      <Button
                        style={transition()}
                        label={t("library.details")}
                        icon="info"
                        variant="secondary"
                        onPress={() => {
                          const item = activeHero();
                          if (item) {
                            props.onOpenDetail(
                              item.id,
                              undefined,
                              undefined,
                              undefined,
                              item.sourceRef,
                              item.mergedSources,
                            );
                          }
                        }}
                      />
                    </View>
                  </View>

                  {featuredItems().length > 1 ? (
                    <View class="flex-row items-center gap-2">
                      <Button
                        style={transition()}
                        icon="chevron-left"
                        variant="ghost"
                        size="icon-sm"
                        accessibilityLabel={t("library.prev")}
                        onPress={() => {
                          const len = featuredItems().length;
                          if (len > 1) selectHero((heroIndex() - 1 + len) % len, -1);
                        }}
                      />
                      <View class="flex-row items-center gap-1.5">
                        <Each of={featuredItems()} key={(entry) => entry.id}>
                          {(heroEntry, idx) => {
                            const active = () => {
                              const len = featuredItems().length;
                              return len > 0 && idx() === heroIndex() % len;
                            };
                            return active() ? (
                              <View
                                focusable
                                accessibilityLabel={heroEntry().title}
                                class="bg-foreground/30"
                                style={heroDotTrackStyle(true)}
                                onPress={() => carousel.reset()}
                              >
                                <View
                                  class="bg-foreground"
                                  style={heroDotFillAnimatedStyle(carousel.progressAnim)}
                                />
                              </View>
                            ) : (
                              <View
                                focusable
                                accessibilityLabel={heroEntry().title}
                                class="bg-foreground"
                                style={heroDotStyle(false)}
                                onPress={() => {
                                  const len = featuredItems().length;
                                  const currentIdx = len > 0 ? heroIndex() % len : 0;
                                  selectHero(idx(), idx() > currentIdx ? 1 : -1);
                                }}
                              />
                            );
                          }}
                        </Each>
                      </View>
                      <Text class="text-foreground/75 text-xs tabular-nums">
                        {(heroIndex() % Math.max(1, featuredItems().length)) + 1} / {featuredItems().length}
                      </Text>
                      <Button
                        style={transition()}
                        icon="chevron-right"
                        variant="ghost"
                        size="icon-sm"
                        accessibilityLabel={t("library.next")}
                        onPress={() => {
                          const len = featuredItems().length;
                          if (len > 1) selectHero((heroIndex() + 1) % len, 1);
                        }}
                      />
                    </View>
                  ) : null}
                </View>
              </View>
            </If>

            {multiServerBrowseEnabled() && failedHomeServerNames().length > 0 ? (
              <View class="px-8">
                <View class="rounded-md border border-border bg-card px-4 py-2.5 flex-row items-center justify-between gap-3">
                  <Text class="text-muted-foreground text-xs flex-1 min-w-0 line-clamp-1">
                    {t("library.partialServersFailed", {
                      servers: failedHomeServerNames(),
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
                <Each of={resumeCards()} key={cardKey}>
                  {(item) => (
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
                  )}
                </Each>
              </HorizontalShelf>
            ) : null}

            {nextUpCards().length > 0 ? (
              <HorizontalShelf {...shelfPosition("nextUp")} title={t("library.nextUp")} cardWidth={mediaLayout.poster.landscape}>
                <Each of={nextUpCards()} key={cardKey}>
                  {(item) => (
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
                  )}
                </Each>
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
                            <Each of={collections()} key={(view) => view.id}>
                              {(view) => {
                                const visible = () => !activeHiddenHomeLibraryIds().has(view().id);
                                return (
                                  <View class="flex-row items-center justify-between gap-2 py-0.5">
                                    <Text class="text-foreground text-xs flex-1 min-w-0 line-clamp-1">
                                      {view().title}
                                    </Text>
                                    <Switch
                                      checked={visible()}
                                      size="sm"
                                      accessibilityLabel={view().title}
                                      onCheckedChange={(e) => handleToggleHomeShelf(view().id, e.checked)}
                                    />
                                  </View>
                                );
                              }}
                            </Each>
                          </View>
                        </Scroll>
                      </View>
                    </PopoverContent>
                  </MotionPopover>
                }
              >
                <Each of={collections()} key={(view) => view.id}>
                  {(view) => (
                    <View
                      focusable
                      accessibilityLabel={view().title}
                      hoverStyle={cardFeedback.hover}
                      activeStyle={cardFeedback.pressed}
                      focusVisibleStyle={cardFeedback.focus}
                      onPress={() => props.onSelectLibrary(view().id)}
                      style={{ width: mediaLayout.poster.library, gap: 8, ...transition("opacity") }}
                    >
                      <View
                        class="rounded-md bg-card overflow-hidden"
                        style={{ width: mediaLayout.poster.library, height: 158, position: "relative" }}
                      >
                        {view().cover ? (
                          <Image
                            src={view().cover!}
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
                              {view().title}
                            </Text>
                          </View>
                        )}
                      </View>
                      <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: 13 }}>
                        {view().title}
                      </Text>
                    </View>
                  )}
                </Each>
              </HorizontalShelf>
            ) : null}

            {shelves().length > 0 ? (
              <Each of={shelves()} key={(shelf) => shelf.view.id}>
                {(shelf) => (
                  <HorizontalShelf
                    {...shelfPosition("view:" + shelf().view.id)}
                    title={t("library.latest", { name: shelf().view.title })}
                    action={
                      <Button
                        style={transition()}
                        label={t("library.all")}
                        variant="ghost"
                        size="sm"
                        onPress={() => props.onSelectLibrary(shelf().view.id)}
                      />
                    }
                  >
                    {portraitRow("view:" + shelf().view.id, () => shelf().items)}
                  </HorizontalShelf>
                )}
              </Each>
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
                {portraitRow("recent", latestCards)}
              </HorizontalShelf>
            ) : null}

            {multiServerBrowseEnabled() && homeSmartShelves().length > 0 ? (
              <Each of={homeSmartShelves()} key={(shelf) => shelf.category}>
                {(shelf) => (
                  <HorizontalShelf
                    {...shelfPosition("smart:" + shelf().category)}
                    title={t(smartCategoryTitleKey[shelf().category])}
                    action={
                      <Button
                        style={transition()}
                        label={t("library.all")}
                        variant="ghost"
                        size="sm"
                        onPress={() => props.onSelectSmartCategory?.(shelf().category)}
                      />
                    }
                  >
                    {portraitRow("smart:" + shelf().category, () => shelf().items)}
                  </HorizontalShelf>
                )}
              </Each>
            ) : null}
          </View>
        )}
      </View>
    </Scroll>
  );
}
