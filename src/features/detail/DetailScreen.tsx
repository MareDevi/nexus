import { contentMotion, favoriteAccentMotion, staggeredReveal, transition } from "../../theme/motion";
import { notifyPageScroll, uiLayout } from "../../theme/layout";
import { MotionPopover } from "../../components/MotionPopover";
import { t } from "nsh/i18n";
import { sources as sourceAdapters } from "../../sources";
import type { SourceIdentity } from "../../sources/catalog";
import { similarCards } from "../media/catalog";
import { mediaLayout } from "../../theme/media";
import { Image, Scroll, Text, View, signal, windowSize } from "nsh";
import {
  Button,
  Input,
  PopoverContent,
  Select,
  Separator,
  Skeleton,
  toast,
} from "nsh-shadcn";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { MediaTitleLogo } from "../../components/media/MediaTitleLogo";
import { PosterTile, posterTransition, type PosterPair, type PosterRoute } from "../../components/media/PosterTile";
import { matchingPosterKey } from "../../components/media/posterMotion";
import {
  buildImageUrl,
  formatBitrateMbps,
  formatFileSizeBytes,
  formatPositionTicks,
  formatRuntimeTicks,
  resolveLogoImageUrl,
  type EmbyMediaItem,
} from "../../lib/emby/media";
import { activeServer } from "../../lib/emby/store";
import { resolveServerForSource } from "../../lib/emby/sourceSession";
import { resolveServerKind } from "../../lib/emby/types";
import { resolveActiveRouteUrl } from "../../lib/mediabrowser/routes";
import {
  getTrackerAdapter,
  TRACKER_ORDER,
  TRACKER_STATUSES,
  type TrackerId,
  type TrackerSearchCandidate,
} from "../../lib/trackers/index";
import {
  bindTrackerRemoteId,
  detailTrackerEntries,
  detailTrackerLoading,
  loadDetailTrackerStatuses,
  searchTrackerForItem,
  trackerAuthStatus,
  beginTrackerEdit,
  detailTrackerContext,
  detailTrackerSaving,
  trackerBindingKey,
  resolveItemTrackerRemoteId,
} from "../../lib/trackers/store";
import {
  detailActions,
  detailEpisodes,
  detailItem,
  detailMergedSources,
  detailSource,
  openMergedSourceInDetail,
  showDetailSkeleton,
  toggleDetailFavorite,
  toggleDetailPlayed,
} from "../media/store";

export interface DetailScreenProps {
  animateEntry: boolean;
  poster?: PosterPair;
  onOpenDetail: (
    itemId: string,
    section?: string,
    poster?: PosterPair,
    route?: PosterRoute,
    targetSource?: SourceIdentity,
  ) => void;
  onScrolledChange?: (scrolled: boolean) => void;
  onPlayItem: (
    item: EmbyMediaItem,
    selection?: {
      sourceId?: string;
      audioIndex?: number;
      subtitleIndex?: number | "off";
      fromStart?: boolean;
      targetSource?: SourceIdentity;
    },
  ) => void;
}

export function DetailScreen(props: DetailScreenProps) {
  const selectedSourceId = signal<string | null>(null);
  const selectedAudioIdx = signal<string | null>(null);
  const selectedSubIdx = signal<string | null>(null);
  const selectedSeason = signal<number | null>(null);
  const selectedEpisodeId = signal<string | null>(null);
  const edit = signal<ReturnType<typeof beginTrackerEdit>>(null);
  const binding = signal<{ id: TrackerId; context: ReturnType<typeof detailTrackerContext> } | null>(null);
  let searchVersion = 0;
  const bindSearchQuery = signal<string>("");
  const bindSearchResults = signal<TrackerSearchCandidate[]>([]);
  const bindSearching = signal<boolean>(false);

  async function handleTrackerSearch(trackerId: TrackerId) {
    const q = bindSearchQuery().trim();
    const target = binding();
    if (!q || !target || target.id !== trackerId) return;
    const version = ++searchVersion;
    const current = () => searchVersion === version && target === binding() &&
      target.context === detailTrackerContext();
    bindSearching.set(true);
    try {
      const results = await searchTrackerForItem(trackerId, q);
      if (!current()) return;
      bindSearchResults.set(results);
      if (results.length === 0) {
        toast(t("detail.trackerSearchEmpty"));
      }
    } catch (err) {
      if (current()) toast(err instanceof Error ? err.message : t("detail.trackerSearchFailed"));
    } finally {
      if (current()) bindSearching.set(false);
    }
  }

  function resolveDetailServerContext() {
    const src = detailSource();
    const srv = src ? resolveServerForSource(src) : activeServer();
    const serverUrl = srv ? resolveActiveRouteUrl(srv) : "";
    const serverKind = src?.serverKind ?? resolveServerKind(srv);
    return { src, server: srv, serverUrl, serverKind };
  }

  const posterImageFor = (item: EmbyMediaItem, url: string, kind: "emby" | "jellyfin") =>
    sourceAdapters[kind].card(url, item).image("portrait");
  const initialCtx = resolveDetailServerContext();
  const preview = detailItem();
  const pair =
    preview && props.poster?.image === posterImageFor(preview, initialCtx.serverUrl, initialCtx.serverKind)
      ? props.poster
      : undefined;
  const entrance = contentMotion(() => detailItem()?.Id, props.animateEntry && !pair);
  const reveal = staggeredReveal(3, props.animateEntry && !!pair);
  const favAccent = favoriteAccentMotion(() => detailItem()?.Id);

  async function handleToggleFavorite() {
    const targetId = detailItem()?.Id;
    if (!targetId) return;
    favAccent.bounce();
    const result = await toggleDetailFavorite();
    if (result.status === "confirmed" && result.favorite === true && detailItem()?.Id === targetId) {
      favAccent.sparkle();
    }
  }

  function matchingPoster(url: string | null) {
    return matchingPosterKey(pair, url, windowSize());
  }

  return (
    <Scroll
      style={{ flex: 1, ...entrance }}
      contentStyle={{ width: "100%" }}
      smoothWheel
      onScroll={(e) => {
        notifyPageScroll();
        props.onScrolledChange?.(e.offset.y > uiLayout.scrollThreshold);
      }}
    >
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showDetailSkeleton() || !detailItem() ? (
          <View class="px-8 pt-24 pb-8" style={{ gap: 24 }}>
            <View style={{ flexDirection: "row", gap: 28 }}>
              <Skeleton style={{ width: 176, height: 264 }} />
              <View style={{ flex: 1, gap: 12 }}>
                <Skeleton style={{ width: 340, height: 36 }} />
                <Skeleton style={{ width: 420, height: 18 }} />
                <Skeleton style={{ width: "100%", height: 64 }} />
              </View>
            </View>
          </View>
        ) : (
          (() => {
            const item = detailItem()!;
            const { src: currentDetailSource, serverUrl, serverKind } = resolveDetailServerContext();
            const posterUrl = posterImageFor(item, serverUrl, serverKind);
            const backdropTag = item.BackdropImageTags?.[0];
            const backdropUrl =
              serverUrl && backdropTag
                ? buildImageUrl(serverUrl, item.Id, "Backdrop", backdropTag, 1920, serverKind)
                : null;
            const logoUrl = resolveLogoImageUrl(serverUrl, item, 800, serverKind);

            const allEps = detailEpisodes();
            const seasonNumbers = Array.from(
              new Set(allEps.map((ep) => ep.ParentIndexNumber ?? 1)),
            ).sort((a, b) => {
              if (a === 0) return 1;
              if (b === 0) return -1;
              return a - b;
            });
            const activeSeason =
              selectedSeason() !== null && seasonNumbers.includes(selectedSeason()!)
                ? selectedSeason()!
                : (seasonNumbers[0] ?? 1);
            const seasonEps = allEps.filter((ep) => (ep.ParentIndexNumber ?? 1) === activeSeason);

            const activeEpisode =
              allEps.length > 0
                ? (allEps.find((e) => e.Id === selectedEpisodeId()) ??
                  seasonEps.find((e) => !e.UserData?.Played) ??
                  seasonEps[0] ??
                  allEps[0])
                : null;
            const playableTarget = activeEpisode ?? item;

            const sources = playableTarget.MediaSources ?? [];
            const activeSource =
              sources.find((s) => s.Id === selectedSourceId()) ?? sources[0] ?? null;
            const streams = activeSource?.MediaStreams ?? [];
            const videoStream = streams.find((s) => s.Type === "Video");
            const audioStreams = streams.filter((s) => s.Type === "Audio");
            const subStreams = streams.filter((s) => s.Type === "Subtitle");
            const primaryAudio = audioStreams.find((a) => a.IsDefault) ?? audioStreams[0];

            const sourceOptions = sources.map((s) => ({
              value: s.Id,
              title: s.Name ?? s.Container?.toUpperCase() ?? t("detail.defaultSource"),
            }));
            const audioOptions = audioStreams.map((a) => ({
              value: String(a.Index),
              title: a.DisplayTitle ?? a.Title ?? a.Language ?? t("detail.audioTrackFallback", { index: a.Index }),
            }));
            const subOptions = [
              { value: "off", title: t("detail.subtitlesOff") },
              ...subStreams.map((s) => ({
                value: String(s.Index),
                title: s.DisplayTitle ?? s.Title ?? s.Language ?? t("detail.subtitleTrackFallback", { index: s.Index }),
              })),
            ];

            const actors = (item.People ?? []).filter((p) => p.Type === "Actor").slice(0, 18);
            const directors = (item.People ?? [])
              .filter((p) => p.Type === "Director")
              .map((p) => p.Name)
              .slice(0, 4)
              .join(" / ");
            const studios = (item.Studios ?? []).map((s) => s.Name).slice(0, 4);
            const externalLinks = item.ExternalUrls ?? [];

            const resumeTicks = playableTarget.UserData?.PlaybackPositionTicks ?? 0;
            const isFav = Boolean(item.UserData?.IsFavorite);
            const isPlayed = Boolean(item.UserData?.Played);

            const activeEpTag = activeEpisode?.IndexNumber
              ? `E${String(activeEpisode.IndexNumber).padStart(2, "0")}`
              : "";

            const metaItems: string[] = [];
            if (item.CommunityRating) metaItems.push(`★ ${item.CommunityRating.toFixed(1)}`);
            if (item.PremiereDate) metaItems.push(item.PremiereDate.slice(0, 10));
            else if (item.ProductionYear) metaItems.push(String(item.ProductionYear));
            const runtime = formatRuntimeTicks(playableTarget.RunTimeTicks ?? item.RunTimeTicks);
            if (runtime) metaItems.push(runtime);
            if (item.OfficialRating) metaItems.push(item.OfficialRating);

            const buildPlaySelection = (fromStart: boolean) => ({
              sourceId: activeSource?.Id,
              audioIndex: selectedAudioIdx() ? Number(selectedAudioIdx()) : undefined,
              subtitleIndex:
                selectedSubIdx() === "off"
                  ? ("off" as const)
                  : selectedSubIdx()
                    ? Number(selectedSubIdx())
                    : undefined,
              fromStart,
              targetSource: currentDetailSource ?? undefined,
            });

            return (
              <View style={{ width: "100%", gap: 36 }}>
                {/* Full-bleed Backdrop Hero under overlaid FloatingNav */}
                <View
                  class="bg-background"
                  style={{
                    width: "100%",
                    minHeight: 450,
                    position: "relative",
                    justifyContent: "flex-end",
                    overflow: "hidden",
                  }}
                >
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
                        opacity: 0.56,
                        maskImage:
                          "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.88) 45%, rgba(0,0,0,0.35) 78%, rgba(0,0,0,0) 100%)",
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
                        "linear-gradient(to right, rgba(0,0,0,0.58) 0%, rgba(0,0,0,0.22) 60%, rgba(0,0,0,0) 100%)",
                      maskImage:
                        "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.8) 65%, rgba(0,0,0,0) 100%)",
                    }}
                  />

                  <View class="px-8 pt-24 pb-10" style={{ width: "100%", gap: 24 }}>
                    <View style={{ flexDirection: "row", gap: 28, alignItems: "flex-end" }}>
                      <View
                        class="rounded-md bg-card overflow-hidden"
                        style={{ width: 176, height: 264 }}
                        {...posterTransition(matchingPoster(posterUrl), "enter")}
                      >
                        {posterUrl ? (
                          <Image
                            src={posterUrl}
                            class="object-cover"
                            style={{ width: 176, height: 264 }}
                          />
                        ) : (
                          <View style={{ flex: 1, padding: 14, justifyContent: "flex-end" }}>
                            <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                              {item.Name}
                            </Text>
                          </View>
                        )}
                      </View>

                      <View style={{ flex: 1, gap: 10 }}>
                        <View style={reveal.group(0)}>
                          <MediaTitleLogo
                            variant="detail"
                            logoUrl={logoUrl}
                            title={item.Name}
                            originalTitle={
                              item.OriginalTitle && item.OriginalTitle !== item.Name
                                ? item.OriginalTitle
                                : undefined
                            }
                          />
                        </View>

                        <View class="gap-2.5" style={reveal.group(1)}>
                          {metaItems.length > 0 ? (
                            <Text class="text-foreground/80" style={{ fontSize: 13 }}>
                              {metaItems.join("  ·  ")}
                            </Text>
                          ) : null}

                          {item.Overview ? (
                            <Text
                              class="text-foreground/75 line-clamp-3"
                              style={{ fontSize: 13.5, lineHeight: 22, maxWidth: 820 }}
                            >
                              {item.Overview}
                            </Text>
                          ) : null}
                        </View>

                        <View
                          style={{
                            ...reveal.group(2),
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 10,
                            marginTop: 6,
                          }}
                        >
                          <Button
                            label={
                              resumeTicks > 0
                                ? activeEpTag
                                  ? t("detail.resumeWithEpisode", { episode: activeEpTag, time: formatPositionTicks(resumeTicks) })
                                  : t("detail.resume", { time: formatPositionTicks(resumeTicks) })
                                : activeEpTag
                                  ? t("detail.playEpisode", { episode: activeEpTag })
                                  : t("detail.playNow")
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(playableTarget, buildPlaySelection(false))}
                          />
                          {resumeTicks > 0 ? (
                            <Button
                              label={t("detail.playFromStart")}
                              variant="secondary"
                              onPress={() => props.onPlayItem(playableTarget, buildPlaySelection(true))}
                            />
                          ) : null}
                          {detailActions().favorite ? (
                            <View style={{ position: "relative", ...favAccent.buttonStyle }}>
                              <View style={favAccent.sparkleStyle} />
                              <Button
                                label={isFav ? t("detail.favorited") : t("detail.favorite")}
                                icon="heart"
                                variant={isFav ? "secondary" : "ghost"}
                                size="sm"
                                onPress={() => void handleToggleFavorite()}
                              />
                            </View>
                          ) : null}
                          {detailActions().played ? (
                            <Button
                              label={isPlayed ? t("detail.played") : t("detail.markPlayed")}
                              icon="check"
                              variant={isPlayed ? "secondary" : "ghost"}
                              size="sm"
                              onPress={() => void toggleDetailPlayed()}
                            />
                          ) : null}
                        </View>
                      </View>
                    </View>

                    {detailMergedSources().length > 1 ? (
                      <View class="gap-2 max-w-4xl">
                        <Text class="text-xs text-foreground/65">
                          {t("detail.crossServerSources")}
                        </Text>
                        <View class="flex-row flex-wrap items-center gap-2">
                          {detailMergedSources().map((src) => {
                            const currentSourceId = currentDetailSource?.sourceId ?? activeServer()?.id;
                            const isCurrent =
                              currentSourceId === src.sourceId &&
                              detailItem()?.Id === src.itemId;
                            return (
                              <Button
                                style={transition()}
                                label={src.sourceName}
                                size="sm"
                                variant={isCurrent ? "default" : "outline"}
                                onPress={() => {
                                  if (!isCurrent) {
                                    void openMergedSourceInDetail(src);
                                  }
                                }}
                              />
                            );
                          })}
                        </View>
                      </View>
                    ) : null}

                    {sources.length > 0 ? (
                      <View style={{ gap: 8, maxWidth: 960 }}>
                        {activeEpisode ? (
                          <Text class="text-foreground/75" style={{ fontSize: 12 }}>
                            {t("detail.currentEpisode", {
                              episode: activeEpTag ? `${activeEpTag} · ` : "",
                              name: activeEpisode.Name,
                            })}
                          </Text>
                        ) : null}
                        <View style={{ flexDirection: "row", gap: 16 }}>
                          <View style={{ flex: 1, gap: 5 }}>
                            <Text class="text-foreground/65" style={{ fontSize: 11 }}>
                              {t("detail.versionVideoTrack")}
                            </Text>
                            <Select
                              items={sourceOptions}
                              value={activeSource?.Id ?? null}
                              size="sm"
                              placeholder={t("detail.chooseVersion")}
                              onValueChange={(e) => {
                                selectedSourceId.set(e.value);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
                            />
                          </View>
                          <View style={{ flex: 1, gap: 5 }}>
                            <Text class="text-foreground/65" style={{ fontSize: 11 }}>
                              {t("detail.audioTrack")}
                            </Text>
                            <Select
                              items={audioOptions}
                              value={selectedAudioIdx() ?? (audioOptions[0]?.value ?? null)}
                              size="sm"
                              placeholder={t("detail.defaultAudioTrack")}
                              onValueChange={(e) => selectedAudioIdx.set(e.value)}
                            />
                          </View>
                          <View style={{ flex: 1, gap: 5 }}>
                            <Text class="text-foreground/65" style={{ fontSize: 11 }}>
                              {t("detail.subtitleTrack")}
                            </Text>
                            <Select
                              items={subOptions}
                              value={selectedSubIdx() ?? (subOptions[1]?.value ?? "off")}
                              size="sm"
                              placeholder={t("detail.defaultSubtitleTrack")}
                              onValueChange={(e) => selectedSubIdx.set(e.value)}
                            />
                          </View>
                        </View>
                      </View>
                    ) : null}
                  </View>
                </View>

                {/* Two-column body: main media shelves on left, clean borderless specs/credits/trackers on right */}
                <View class="px-8" style={{ width: "100%", flexDirection: "row", gap: 40, alignItems: "flex-start" }}>
                  <View style={{ flex: 1, minWidth: 0, gap: 36 }}>
                    {/* Episodes shelf (Tsukimi-style horizontal 16:9 cards + season selector) */}
                    {allEps.length > 0 ? (
                      <HorizontalShelf
                        title={t("detail.episodesCount", { count: seasonEps.length })}
                        cardWidth={mediaLayout.poster.episode}
                        action={
                          seasonNumbers.length > 1 ? (
                            <View style={{ flexDirection: "row", gap: 4, marginRight: 6 }}>
                              {seasonNumbers.map((num) => (
                                <Button
                                  style={transition()}
                                  label={num === 0 ? t("detail.specials") : t("detail.seasonNumber", { number: num })}
                                  size="sm"
                                  variant={activeSeason === num ? "secondary" : "ghost"}
                                  onPress={() => selectedSeason.set(num)}
                                />
                              ))}
                            </View>
                          ) : undefined
                        }
                      >
                        {seasonEps.map((ep) => {
                          const epThumbTag = ep.ImageTags?.Primary;
                          const epThumbUrl =
                            serverUrl && epThumbTag
                              ? buildImageUrl(serverUrl, ep.Id, "Primary", epThumbTag, 520, serverKind)
                              : null;
                          const epProgress = Math.min(
                            100,
                            Math.max(0, Math.round(ep.UserData?.PlayedPercentage ?? 0)),
                          );
                          const epPlayed = Boolean(ep.UserData?.Played);
                          const epLabel = ep.IndexNumber
                            ? `E${String(ep.IndexNumber).padStart(2, "0")}`
                            : "";
                          const isSelected = activeEpisode?.Id === ep.Id;

                          return (
                            <View
                              onPress={() => {
                                selectedEpisodeId.set(ep.Id);
                                selectedSourceId.set(null);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
                              style={{ width: mediaLayout.poster.episode, gap: 8 }}
                            >
                              <View
                                class={
                                  isSelected
                                    ? "rounded-md bg-card overflow-hidden border-2 border-primary"
                                    : "rounded-md bg-card overflow-hidden"
                                }
                                style={{ width: mediaLayout.poster.episode, height: 150, position: "relative" }}
                              >
                                {epThumbUrl ? (
                                  <Image
                                    src={epThumbUrl}
                                    class="object-cover"
                                    style={{ width: mediaLayout.poster.episode, height: 150 }}
                                  />
                                ) : (
                                  <View
                                    style={{
                                      flex: 1,
                                      alignItems: "center",
                                      justifyContent: "center",
                                    }}
                                  >
                                    <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                                      {epLabel || ep.Name}
                                    </Text>
                                  </View>
                                )}

                                {epProgress > 0 && epProgress < 95 ? (
                                  <View
                                    style={{
                                      position: "absolute",
                                      left: 10,
                                      right: 10,
                                      bottom: 10,
                                      height: 3,
                                      backgroundColor: "rgba(255,255,255,0.25)",
                                      borderRadius: 99,
                                    }}
                                  >
                                    <View
                                      style={{
                                        width: `${epProgress}%`,
                                        height: 3,
                                        backgroundColor: "#f4f4f5",
                                        borderRadius: 99,
                                      }}
                                    />
                                  </View>
                                ) : null}
                              </View>

                              <View style={{ gap: 3 }}>
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 8,
                                  }}
                                >
                                  <Text
                                    class="text-foreground font-medium line-clamp-1"
                                    style={{ fontSize: 13, flex: 1 }}
                                  >
                                    {epLabel ? `${epLabel} · ` : ""}
                                    {ep.Name}
                                  </Text>
                                  <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                    {[epPlayed ? t("detail.played") : "", formatRuntimeTicks(ep.RunTimeTicks)]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </Text>
                                </View>
                                {ep.Overview ? (
                                  <Text
                                    class="text-muted-foreground line-clamp-2"
                                    style={{ fontSize: 11.5, lineHeight: 17 }}
                                  >
                                    {ep.Overview}
                                  </Text>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}
                      </HorizontalShelf>
                    ) : null}

                    {/* Actors & Voice Cast with real Emby portraits */}
                    {actors.length > 0 ? (
                      <HorizontalShelf title={t("detail.cast")} cardWidth={mediaLayout.poster.person}>
                        {actors.map((person) => {
                          const portraitUrl =
                            serverUrl && person.Id && person.PrimaryImageTag
                              ? buildImageUrl(
                                  serverUrl,
                                  person.Id,
                                  "Primary",
                                  person.PrimaryImageTag,
                                  320,
                                  serverKind,
                                )
                              : null;
                          return (
                            <View style={{ width: mediaLayout.poster.person, gap: 8 }}>
                              <View
                                class="rounded-md bg-card overflow-hidden"
                                style={{ width: mediaLayout.poster.person, height: 186 }}
                              >
                                {portraitUrl ? (
                                  <Image
                                    src={portraitUrl}
                                    class="object-cover"
                                    style={{ width: mediaLayout.poster.person, height: 186 }}
                                  />
                                ) : (
                                  <View
                                    style={{
                                      flex: 1,
                                      alignItems: "center",
                                      justifyContent: "center",
                                      padding: 10,
                                    }}
                                  >
                                    <Text
                                      class="text-muted-foreground font-semibold"
                                      style={{ fontSize: 20 }}
                                    >
                                      {person.Name.slice(0, 1)}
                                    </Text>
                                  </View>
                                )}
                              </View>
                              <View style={{ gap: 2 }}>
                                <Text
                                  class="text-foreground font-medium line-clamp-1"
                                  style={{ fontSize: 13 }}
                                >
                                  {person.Name}
                                </Text>
                                {person.Role ? (
                                  <Text
                                    class="text-muted-foreground line-clamp-1"
                                    style={{ fontSize: 11 }}
                                  >
                                    {person.Role}
                                  </Text>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}
                      </HorizontalShelf>
                    ) : null}

                    {/* Similar / Recommended shelf */}
                    {similarCards().length > 0 ? (
                      <HorizontalShelf title={t("detail.similar")}>
                        {similarCards().map((sim) => (
                          <PosterTile
                            item={sim}
                            onOpen={props.onOpenDetail}
                          />
                        ))}
                      </HorizontalShelf>
                    ) : null}
                  </View>

                  {/* Clean borderless right info column */}
                  <View
                    class="border-l border-border pl-7"
                    style={{ width: 300, gap: 22 }}
                  >
                    {activeSource ? (
                      <View style={{ gap: 10 }}>
                        <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                          {t("detail.mediaSpecs")}
                        </Text>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.file")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {[
                              activeSource.Container?.toUpperCase(),
                              formatFileSizeBytes(activeSource.Size),
                            ]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.video")}
                          </Text>
                          <Text class="text-foreground line-clamp-1" style={{ fontSize: 12 }}>
                            {videoStream?.DisplayTitle ??
                              [
                                videoStream?.Codec?.toUpperCase(),
                                videoStream?.Width && videoStream?.Height
                                  ? `${videoStream.Width}×${videoStream.Height}`
                                  : "",
                              ]
                                .filter(Boolean)
                                .join(" · ") ??
                              "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.dynamicRange")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {videoStream?.VideoRange ?? "SDR"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.bitrate")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {formatBitrateMbps(activeSource.Bitrate) || "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.audio")}
                          </Text>
                          <Text class="text-foreground line-clamp-1" style={{ fontSize: 12 }}>
                            {primaryAudio?.DisplayTitle ??
                              [
                                primaryAudio?.Codec?.toUpperCase(),
                                primaryAudio?.ChannelLayout ??
                                  (primaryAudio?.Channels ? `${primaryAudio.Channels}ch` : ""),
                              ]
                                .filter(Boolean)
                                .join(" · ") ??
                              "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("detail.subtitleTrack")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {subStreams.length > 0 ? t("detail.trackCount", { count: subStreams.length }) : t("detail.none")}
                          </Text>
                        </View>
                      </View>
                    ) : null}

                    {activeSource ? <Separator /> : null}

                    <View style={{ gap: 10 }}>
                      <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                        {t("detail.productionInfo")}
                      </Text>
                      {directors ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            {t("detail.director")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {directors}
                          </Text>
                        </View>
                      ) : null}
                      {studios.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            {t("detail.studio")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {studios.join(" · ")}
                          </Text>
                        </View>
                      ) : null}
                      {item.Genres && item.Genres.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            {t("detail.genres")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {item.Genres.join(" · ")}
                          </Text>
                        </View>
                      ) : null}
                      {externalLinks.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            {t("detail.externalLinks")}
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {externalLinks.map((l) => l.Name).join(" · ")}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    <Separator />

                    <View style={{ gap: 12 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                          {t("detail.trackerSync")}
                        </Text>
                        {detailTrackerLoading() ? (
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            {t("detail.syncing")}
                          </Text>
                        ) : null}
                      </View>

                      {TRACKER_ORDER.map((id) => {
                        const adapter = getTrackerAdapter(id);
                        const connected = trackerAuthStatus()[id];
                        const entry = detailTrackerEntries()[id];
                        const bKey = trackerBindingKey(item);
                        const context = detailTrackerContext();
                        const ready = context?.itemId === item.Id && context.key === bKey;
                        const boundId = resolveItemTrackerRemoteId(item, id);
                        const editor = edit();
                        const target = binding();
                        const openEditor = () => edit.set(beginTrackerEdit(item, id));
                        const openBinding = () => {
                          binding.set({ id, context });
                          bindSearching.set(false);
                          bindSearchQuery.set(item.OriginalTitle || item.Name);
                          bindSearchResults.set([]);
                        };

                        const summaryText = entry
                          ? [
                              t(`tracker.${entry.status}`),
                              entry.totalEpisodes
                                ? t("tracker.progress", { count: entry.progress, total: entry.totalEpisodes })
                                : entry.progress > 0
                                  ? t("tracker.episode", { count: entry.progress })
                                  : "",
                              entry.score > 0 ? `★ ${entry.score}` : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")
                          : boundId
                            ? `#${boundId}`
                            : connected
                              ? t("tracker.unmatched")
                              : t("tracker.unauthorized");

                        return (
                          <View style={{ gap: 6 }}>
                            <View
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                              }}
                            >
                              <Text class="text-foreground font-medium" style={{ fontSize: 12.5 }}>
                                {adapter.displayName}
                              </Text>
                              <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                                {summaryText}
                              </Text>
                            </View>

                            {connected ? (
                              <View style={{ flexDirection: "row", gap: 6 }}>
                                <MotionPopover
                                  open={editor?.trackerId === id && editor.context === context}
                                  onOpenChange={(e) => e.open ? openEditor() : edit.set(null)}
                                  placement="left"
                                  align="start"
                                  offset={8}
                                  trigger={
                                    <Button
                                      label={detailTrackerSaving()[id] ? t("detail.saving") : t("detail.statusAndScore")}
                                      onPress={openEditor}
                                      disabled={!ready || !boundId || detailTrackerLoading() || detailTrackerSaving()[id]}
                                      size="sm"
                                      variant="ghost"
                                    />
                                  }
                                >
                                  <PopoverContent style={{ width: 248, padding: 12, gap: 10 }}>
                                    <Text class="text-foreground font-semibold" style={{ fontSize: 12.5 }}>
                                      {item.Name} · {adapter.displayName} #{boundId}
                                    </Text>
                                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                      {TRACKER_STATUSES.map((status) => (
                                        <Button
                                          label={t(`tracker.${status}`)}
                                          size="sm"
                                          variant={entry?.status === status ? "default" : "outline"}
                                          onPress={() => {
                                            edit.set(null);
                                            void editor?.submit({
                                              status,
                                            });
                                          }}
                                        />
                                      ))}
                                    </View>
                                    <Separator />
                                    <Text class="text-muted-foreground font-medium" style={{ fontSize: 11.5 }}>
                                      {t("detail.scoreRange")}
                                    </Text>
                                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((score) => (
                                        <Button
                                          label={String(score)}
                                          size="sm"
                                          variant={
                                            entry && Math.round(entry.score) === score
                                              ? "default"
                                              : "ghost"
                                          }
                                          onPress={() => {
                                            edit.set(null);
                                            void editor?.submit({ score });
                                          }}
                                        />
                                      ))}
                                    </View>
                                  </PopoverContent>
                                </MotionPopover>

                                <MotionPopover
                                  open={target?.id === id && target.context === context}
                                  onOpenChange={(e) => e.open ? openBinding() : binding.set(null)}
                                  placement="left"
                                  align="start"
                                  offset={8}
                                  trigger={
                                    <Button
                                      label={boundId ? t("detail.rebind") : t("detail.bind")}
                                      onPress={openBinding}
                                      disabled={!ready}
                                      size="sm"
                                      variant="ghost"
                                    />
                                  }
                                >
                                  <PopoverContent style={{ width: 296, padding: 12, gap: 10 }}>
                                    <Text class="text-foreground font-semibold" style={{ fontSize: 12.5 }}>
                                      {t("detail.bindTitle", { name: adapter.displayName })}
                                    </Text>
                                    <View style={{ flexDirection: "row", gap: 6 }}>
                                      <View style={{ flex: 1 }}>
                                        <Input
                                          value={bindSearchQuery()}
                                          placeholder={t("detail.searchPlaceholder")}
                                          onChange={(e) => {
                                            searchVersion++;
                                            bindSearchQuery.set(e.value);
                                            bindSearchResults.set([]);
                                            bindSearching.set(false);
                                          }}
                                        />
                                      </View>
                                      <Button
                                        label={bindSearching() ? t("detail.searching") : t("detail.search")}
                                        size="sm"
                                        variant="secondary"
                                        disabled={bindSearching()}
                                        onPress={() => void handleTrackerSearch(id)}
                                      />
                                    </View>
                                    {bindSearchResults().length > 0 ? (
                                      <View style={{ gap: 6 }}>
                                        {bindSearchResults().slice(0, 5).map((cand) => (
                                          <Button
                                            label={[
                                              cand.title,
                                              cand.year ? `(${cand.year})` : "",
                                              cand.totalEpisodes ? t("detail.episodeShort", { count: cand.totalEpisodes }) : "",
                                            ]
                                              .filter(Boolean)
                                              .join(" ")}
                                            size="sm"
                                            variant="ghost"
                                            onPress={() => {
                                              if (!target || target !== binding() || target.id !== id ||
                                                  target.context !== detailTrackerContext() ||
                                                  !bindSearchResults().includes(cand)) return;
                                              binding.set(null);
                                              if (!bindTrackerRemoteId(bKey, id, cand.remoteId)) return;
                                              toast(t("detail.boundToast", { tracker: adapter.displayName, title: cand.title }));
                                              void loadDetailTrackerStatuses(item);
                                            }}
                                          />
                                        ))}
                                      </View>
                                    ) : null}
                                  </PopoverContent>
                                </MotionPopover>
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  </View>
                </View>
              </View>
            );
          })()
        )}
      </View>
    </Scroll>
  );
}
