import { computed, effect, Image, List, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Separator, Spinner } from "nsh-shadcn";
import { buildImageUrl, type EmbyMediaItem } from "../../lib/emby/media";
import { ticksToSeconds } from "../../lib/mediabrowser/playback";
import { overlayMotion, transition } from "../../theme/motion";
import {
  clearOsdHoverRegion,
  formatPlaybackClock,
  setPointerInOsd,
  sortSeriesEpisodes,
} from "./store";

export interface EpisodeSeasonGroups {
  seasons: number[];
  bySeason: Map<number, EmbyMediaItem[]>;
}

/** Groups episodes by season (regular seasons ascending, Specials/0 last) with episodes sorted in order. */
export function groupEpisodesBySeason(episodes: EmbyMediaItem[]): EpisodeSeasonGroups {
  const sorted = sortSeriesEpisodes(episodes);
  const bySeason = new Map<number, EmbyMediaItem[]>();
  for (const ep of sorted) {
    const season = ep.ParentIndexNumber ?? 1;
    let list = bySeason.get(season);
    if (!list) {
      list = [];
      bySeason.set(season, list);
    }
    list.push(ep);
  }
  const seasons = Array.from(bySeason.keys()).sort((a, b) => {
    if (a === 0) return 1;
    if (b === 0) return -1;
    return a - b;
  });
  return { seasons, bySeason };
}

export interface EpisodeSidebarProps {
  open: () => boolean;
  currentItem: () => EmbyMediaItem | null;
  episodes: () => EmbyMediaItem[];
  loading: () => boolean;
  serverUrl: () => string | null;
  serverKind: () => "emby" | "jellyfin" | undefined;
  onSelectEpisode: (episode: EmbyMediaItem) => void;
  onClose: () => void;
}

export function EpisodeSidebar(props: EpisodeSidebarProps) {
  const drawer = overlayMotion(props.open);
  const selectedSeason = signal<number | null>(null);

  const grouped = computed(() => groupEpisodesBySeason(props.episodes()));

  // Sync active season tab to the currently playing episode when opening or switching episodes.
  effect(() => {
    const open = props.open();
    const cur = props.currentItem();
    const { seasons } = grouped();
    if (!open) return;
    if (cur && typeof cur.ParentIndexNumber === "number" && seasons.includes(cur.ParentIndexNumber)) {
      selectedSeason.set(cur.ParentIndexNumber);
    } else if (cur && seasons.includes(1)) {
      selectedSeason.set(1);
    } else if (seasons.length > 0) {
      selectedSeason.set(seasons[0] ?? null);
    }
  });

  effect(() => {
    if (!drawer.mounted()) {
      clearOsdHoverRegion("episodes");
    }
  });

  const activeSeason = computed(() => {
    const { seasons } = grouped();
    const manual = selectedSeason();
    if (manual !== null && seasons.includes(manual)) return manual;
    const curSeason = props.currentItem()?.ParentIndexNumber ?? 1;
    if (seasons.includes(curSeason)) return curSeason;
    return seasons[0] ?? 1;
  });

  const visibleEpisodes = computed(() => grouped().bySeason.get(activeSeason()) ?? []);

  return (
    <>
      {drawer.mounted() ? (
        <View
          accessibilityElementsHidden={!drawer.shown()}
          class="absolute inset-0"
          style={{ pointerEvents: drawer.shown() ? "auto" : "none" }}
        >
          {/* Click-outside scrim */}
          <View
            class="absolute inset-0 bg-black/35"
            style={{ opacity: drawer.style("right").opacity }}
            onPress={props.onClose}
          />

          {/* Right-docked episode sidebar */}
          <View
            onMouseEnter={() => setPointerInOsd(true, "episodes")}
            onMouseLeave={() => setPointerInOsd(false, "episodes")}
            class="absolute top-0 right-0 bottom-0 w-96 bg-background/95 border-l border-border flex-col"
            style={drawer.style("right")}
          >
            {/* Header */}
            <View class="flex-row items-center justify-between gap-3 px-4 pt-4 pb-3">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-sm font-semibold text-foreground line-clamp-1">
                  {props.currentItem()?.SeriesName || t("player.episodes")}
                </Text>
                <Text class="text-xs text-muted-foreground tabular-nums">
                  {t("detail.episodesCount", { count: visibleEpisodes().length })}
                </Text>
              </View>
              <Button
                label=""
                icon="x"
                variant="ghost"
                size="sm"
                accessibilityLabel={t("common.close")}
                onPress={props.onClose}
              />
            </View>

            {/* Season switcher (only when series has multiple seasons/specials) */}
            {grouped().seasons.length > 1 ? (
              <View class="px-4 pb-3">
                <Scroll horizontal>
                  <View class="flex-row items-center gap-1.5">
                    <Each of={grouped().seasons}>
                      {(seasonNum) => {
                        const isSelected = () => activeSeason() === seasonNum();
                        return (
                          <Button
                            style={transition()}
                            label={
                              seasonNum() === 0
                                ? t("detail.specials")
                                : t("detail.seasonNumber", { number: seasonNum() })
                            }
                            size="xs"
                            variant={isSelected() ? "secondary" : "ghost"}
                            onPress={() => selectedSeason.set(seasonNum())}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
              </View>
            ) : null}

            <Separator />

            {/* Episode list (virtualized with native cell recycling) */}
            {props.loading() && visibleEpisodes().length === 0 ? (
              <View class="flex-1 items-center justify-center gap-2 p-6">
                <Spinner />
                <Text class="text-xs text-muted-foreground">{t("library.loading")}</Text>
              </View>
            ) : visibleEpisodes().length === 0 ? (
              <View class="flex-1 items-center justify-center p-6">
                <Text class="text-xs text-muted-foreground">{t("player.noEpisodes")}</Text>
              </View>
            ) : (
              <List
                class="flex-1"
                contentClass="p-3 gap-2"
                each={visibleEpisodes()}
                keyExtractor={(ep) => ep.Id}
                estimatedItemSize={84}
                smoothWheel
              >
                {(ep) => {
                  const isCurrent = () => props.currentItem()?.Id === ep().Id;
                  const thumbUrl = () => {
                    const currentEp = ep();
                    const thumbTag = currentEp.ImageTags?.Primary;
                    const url = props.serverUrl();
                    return url && thumbTag
                      ? buildImageUrl(url, currentEp.Id, "Primary", thumbTag, 320, props.serverKind())
                      : null;
                  };
                  const epCode = () => {
                    const num = ep().IndexNumber;
                    return typeof num === "number" ? `E${String(num).padStart(2, "0")}` : "";
                  };
                  const durationText = () => {
                    const sec = ticksToSeconds(ep().RunTimeTicks);
                    return sec > 0 ? formatPlaybackClock(sec) : "";
                  };
                  const played = () => Boolean(ep().UserData?.Played);
                  const progress = () =>
                    Math.min(100, Math.max(0, Math.round(ep().UserData?.PlayedPercentage ?? 0)));

                  return (
                    <View
                      onPress={() => props.onSelectEpisode(ep())}
                      class={
                        isCurrent()
                          ? "flex-row items-center gap-3 p-2 rounded-md bg-secondary border border-primary/50"
                          : "flex-row items-center gap-3 p-2 rounded-md hover:bg-secondary/60 border border-transparent"
                      }
                      style={transition()}
                    >
                      {/* Compact 16:9 thumbnail */}
                      <View class="w-28 h-16 rounded overflow-hidden bg-card shrink-0 relative">
                        {thumbUrl() ? (
                          <Image src={thumbUrl()!} class="w-28 h-16 object-cover" />
                        ) : (
                          <View class="flex-1 items-center justify-center">
                            <Text class="text-xs font-medium text-muted-foreground tabular-nums">
                              {epCode() || "—"}
                            </Text>
                          </View>
                        )}
                        {progress() > 0 && !played() ? (
                          <View class="absolute left-0 right-0 bottom-0 h-1 bg-black/50">
                            <View
                              class="h-1 bg-primary"
                              style={{ width: `${progress()}%` }}
                            />
                          </View>
                        ) : null}
                      </View>

                      {/* Episode metadata */}
                      <View class="flex-1 min-w-0 gap-1">
                        <View class="flex-row items-center gap-2">
                          {epCode() ? (
                            <Text
                              class={
                                isCurrent()
                                  ? "text-xs font-semibold text-primary tabular-nums"
                                  : "text-xs font-medium text-muted-foreground tabular-nums"
                              }
                            >
                              {epCode()}
                            </Text>
                          ) : null}
                          {durationText() ? (
                            <Text class="text-xs text-muted-foreground tabular-nums">
                              {durationText()}
                            </Text>
                          ) : null}
                          {isCurrent() ? (
                            <Text class="text-xs font-medium text-primary">
                              {t("player.episodePlaying")}
                            </Text>
                          ) : played() ? (
                            <Text class="text-xs text-muted-foreground">
                              {t("player.episodeWatched")}
                            </Text>
                          ) : null}
                        </View>
                        <Text
                          class={
                            isCurrent()
                              ? "text-xs font-semibold text-foreground line-clamp-2"
                              : "text-xs font-medium text-foreground/90 line-clamp-2"
                          }
                        >
                          {ep().Name}
                        </Text>
                      </View>
                    </View>
                  );
                }}
              </List>
            )}
          </View>
        </View>
      ) : null}
    </>
  );
}
