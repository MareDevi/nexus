import { cardFeedback, heroBackdropMask, heroDotStyle, heroMotion, popupTransition, reducedMotion, transition } from "../../theme/motion";
import { uiLayout } from "../../theme/layout";
import { t } from "nsh/i18n";
import { mediaLayout } from "../../theme/media";
import { Image, Scroll, Text, View, signal, windowSize } from "nsh";
import { ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { Button, PopoverContent, Skeleton, Switch } from "nsh-shadcn";
import { MotionPopover } from "../../components/MotionPopover";
import { activeHiddenHomeLibraryIds, setHomeLibraryVisible, showAllHomeLibraries } from "../../lib/config";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { PosterTile, type PosterNavigation } from "../../components/media/PosterTile";
import { duplicateItemIds } from "../../components/media/posterMotion";
import type { MediaCard } from "../../sources/catalog";
import { collections, shelves, latestCards, resumeCards, nextUpCards } from "../media/catalog";
import {
  browsePosition,
  homeShelves,
  loadHomeFeed,
  markResumeItemPlayed,
  removeResumeItem,
  showHomeSkeleton,
  toggleResumeItemFavorite,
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
  onSelectLibrary: (libraryId?: string) => void;
  onPlayItem: (id: string) => void;
  onScrolledChange?: (scrolled: boolean) => void;
}

export function HomeScreen(props: HomeScreenProps) {
  const heroIndex = signal(browsePosition.hero);
  const heroDirection = signal<-1 | 0 | 1>(0);
  const manageShelvesOpen = signal(false);

  function handleToggleHomeShelf(libraryId: string, visible: boolean) {
    setHomeLibraryVisible(libraryId, visible);
    if (visible && !homeShelves().some((s) => s.view.Id === libraryId)) {
      void loadHomeFeed(true);
    }
  }
  function selectHero(index: number, direction: -1 | 0 | 1 = 0) {
    heroDirection.set(direction);
    browsePosition.hero = index;
    heroIndex.set(index);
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
      <PosterTile
        item={item}
        route="home"
        section={section}
        pairPoster={!duplicates.has(item.id)}
        restorePoster={props.restorePoster}
        onOpen={props.onOpenDetail}
      />
    ));
  }

  const heroHeight = () => Math.max(580, Math.round(windowSize().height * 0.62));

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

  const activeHero = () => {
    const list = featuredItems();
    if (list.length === 0) return null;
    return list[heroIndex() % list.length] ?? list[0];
  };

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
      contentOffset={{ y: browsePosition.home }}
      onScroll={e => {
        browsePosition.home = e.offset.y;
        props.onScrolledChange?.(e.offset.y > uiLayout.scrollThreshold);
      }}
    >
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showHomeSkeleton() ? (
          <View style={{ width: "100%", gap: 28 }}>
            <Skeleton style={{ height: heroHeight(), width: "100%" }} />
            <View class="px-8" style={{ flexDirection: "row", gap: 20 }}>
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
            </View>
          </View>
        ) : (
          <View style={{ width: "100%", gap: 36 }}>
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
                    style={{
                      width: "100%",
                      height: heroHeight(),
                      position: "relative",
                      justifyContent: "flex-end",
                      overflow: "hidden",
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
                      <View style={{ maxWidth: 680, gap: 12, ...heroAnim.foregroundStyle() }}>
                        {metaParts.length > 0 ? (
                          <Text class="text-foreground/85" style={{ fontSize: 13 }}>
                            {metaParts.join("  ·  ")}
                          </Text>
                        ) : null}
                        <Text
                          class="text-foreground font-semibold"
                          style={{ fontSize: 46, lineHeight: 50 }}
                        >
                          {item.series ? `${item.series} · ${item.title}` : item.title}
                        </Text>
                        {item.overview ? (
                          <Text
                            class="text-foreground/80 line-clamp-2"
                            style={{ fontSize: 14, lineHeight: 22 }}
                          >
                            {item.overview}
                          </Text>
                        ) : null}

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 6 }}>
                          <Button
                            style={transition()}
                            label={
                              resumePos && resumePos > 0
                                ? t("library.resumeAt", { time: formatPlaybackClock(resumePos) })
                                : t("library.play")
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(item.id)}
                          />
                          <Button
                            style={transition()}
                            label={t("library.details")}
                            icon="info"
                            variant="secondary"
                            onPress={() => props.onOpenDetail(item.id)}
                          />
                        </View>
                      </View>

                      {list.length > 1 ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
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
                              return (
                                <View
                                  focusable
                                  accessibilityLabel={heroEntry.title}
                                  class="bg-foreground"
                                  style={heroDotStyle(active)}
                                  onPress={() => {
                                    if (!active) selectHero(idx, idx > currentIdx ? 1 : -1);
                                  }}
                                />
                              );
                            })}
                          </View>
                          <Text class="text-foreground/75" style={{ fontSize: 12 }}>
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

            {resumeCards().length > 0 ? (
              <HorizontalShelf {...shelfPosition("resume")} title={t("library.resume")} cardWidth={mediaLayout.poster.landscape}>
                {resumeCards().map((item) => {
                  const menuItemClass =
                    "px-2.5 py-1.5 rounded-sm text-sm text-popover-foreground hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground";
                  const destructiveItemClass =
                    "px-2.5 py-1.5 rounded-sm text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10";
                  return (
                    <ContextMenu
                      popupClass="min-w-48 rounded-md border border-border bg-popover p-1 shadow-md"
                      popupStyle={popupTransition(true)}
                      popupStartingClass={reducedMotion() ? null : "opacity-0"}
                      popupEndingStyle={reducedMotion() ? {} : { ...popupTransition(false), opacity: 0 }}
                      trigger={
                        <PosterTile
                          item={item}
                          variant="landscape"
                          section="resume"
                          restorePoster={props.restorePoster}
                          onOpen={props.onOpenDetail}
                        />
                      }
                    >
                      <MenuItem class={menuItemClass} onSelect={() => props.onPlayItem(item.id)}>
                        <Text class="text-sm text-popover-foreground">
                          {item.resumeSeconds && item.resumeSeconds > 0
                            ? t("library.resumeAt", { time: formatPlaybackClock(item.resumeSeconds) })
                            : t("library.play")}
                        </Text>
                      </MenuItem>
                      <MenuItem class={menuItemClass} onSelect={() => props.onOpenDetail(item.id, "resume")}>
                        <Text class="text-sm text-popover-foreground">{t("library.details")}</Text>
                      </MenuItem>
                      <MenuSeparator class="my-1 h-px bg-border" />
                      <MenuItem class={menuItemClass} onSelect={() => void markResumeItemPlayed(item.id)}>
                        <Text class="text-sm text-popover-foreground">{t("library.markPlayed")}</Text>
                      </MenuItem>
                      <MenuItem
                        class={menuItemClass}
                        onSelect={() => void toggleResumeItemFavorite(item.id, !item.isFavorite)}
                      >
                        <Text class="text-sm text-popover-foreground">
                          {item.isFavorite ? t("library.removeFromFavorites") : t("library.addToFavorites")}
                        </Text>
                      </MenuItem>
                      <MenuSeparator class="my-1 h-px bg-border" />
                      <MenuItem
                        destructive
                        class={destructiveItemClass}
                        onSelect={() => void removeResumeItem(item.id)}
                      >
                        <Text class="text-sm text-destructive">{t("library.removeFromResume")}</Text>
                      </MenuItem>
                    </ContextMenu>
                  );
                })}
              </HorizontalShelf>
            ) : null}

            {nextUpCards().length > 0 ? (
              <HorizontalShelf {...shelfPosition("nextUp")} title={t("library.nextUp")} cardWidth={mediaLayout.poster.landscape}>
                {nextUpCards().map((item) => (
                  <PosterTile
                    item={item}
                    variant="landscape"
                    section="nextUp"
                    restorePoster={props.restorePoster}
                    onOpen={props.onOpenDetail}
                  />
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
          </View>
        )}
      </View>
    </Scroll>
  );
}
