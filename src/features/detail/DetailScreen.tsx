import { contentMotion, detailHeroBackdropStyle, dialogPanelMotion, favoriteAccentMotion, reducedMotion, scrollHeroMotion, staggeredReveal, transition } from "../../theme/motion";
import { heroBannerHeight, notifyPageScroll, uiLayout } from "../../theme/layout";
import { MotionDialog } from "../../components/MotionDialog";
import { MotionPopover } from "../../components/MotionPopover";
import { t } from "nsh/i18n";
import { sources as sourceAdapters } from "../../sources";
import type { MergedWorkSource, SourceIdentity } from "../../sources/catalog";
import { similarCards } from "../media/catalog";
import { mediaLayout } from "../../theme/media";
import { Image, Scroll, Text, View, createAnimatedValue, signal, windowSize, type AnimatedValue } from "nsh";
import {
  Button,
  Input,
  PopoverContent,
  Select,
  Separator,
  toast,
} from "nsh-shadcn";
import { DetailSkeleton } from "../../components/media/MediaSkeletons";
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
  resolveBackdropImageUrl,
  resolveLogoImageUrl,
  type EmbyMediaItem,
} from "../../lib/emby/media";
import { activeServer } from "../../lib/emby/store";
import { multiServerBrowseEnabled, savedServers } from "../../lib/config";
import { resolveServerForSource } from "../../lib/emby/sourceSession";
import { resolveServerKind } from "../../lib/emby/types";
import {
  getRouteMetrics,
  resolveActiveRoute,
  resolveActiveRouteUrl,
} from "../../lib/mediabrowser/routes";
import { computeWorkMergeKey, isWeakMergeKey } from "../search/aggregate";
import { playbackVersionMode } from "../player/preferences";
import { playerCurrentItem, playerSourceUnavailable } from "../player/store";
import {
  evaluateVersionDecision,
  type BandwidthStatus,
  type ThroughputSample,
  type VersionSelectionOrigin,
} from "./versionDecision";
import { collectCrossServerCandidates } from "./crossServerVersions";
import {
  clearPinnedWorkVersion,
  getLastPlayedItemVersion,
  getPinnedWorkVersion,
  setPinnedWorkVersion,
} from "./versionPreferences";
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
  detailFocusEpisodeId,
  detailItem,
  detailMergedSources,
  detailPeerEntries,
  detailSource,
  openMergedSourceInDetail,
  showDetailSkeleton,
  toggleDetailFavorite,
  toggleDetailPlayed,
} from "../media/store";
import { resolveInitialEpisodeSelection } from "./episodeDetailTarget";
import { SeasonSelector } from "./SeasonSelector";

export interface DetailScreenProps {
  animateEntry: boolean;
  poster?: PosterPair;
  scrollY?: AnimatedValue;
  onOpenDetail: (
    itemId: string,
    section?: string,
    poster?: PosterPair,
    route?: PosterRoute,
    targetSource?: SourceIdentity,
    mergedSources?: MergedWorkSource[],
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
  const selectedCandidateKey = signal<string | null>(null);
  const selectedAudioIdx = signal<string | null>(null);
  const selectedSubIdx = signal<string | null>(null);
  const selectedSeason = signal<number | null>(null);
  const selectedEpisodeId = signal<string | null>(null);
  const compareExpanded = signal<boolean | null>(null);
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
  const scrollY = props.scrollY ?? createAnimatedValue(0);
  const heroScroll = scrollHeroMotion(scrollY, () => heroBannerHeight(windowSize().height));
  const compareDialogMotion = dialogPanelMotion(() => Boolean(compareExpanded()));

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
      scrollValue={scrollY}
      onScroll={(e) => {
        notifyPageScroll();
        props.onScrolledChange?.(e.offset.y > uiLayout.scrollThreshold);
      }}
    >
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showDetailSkeleton() || !detailItem() ? (
          <DetailSkeleton />
        ) : (
          (() => {
            const item = detailItem()!;
            const { src: currentDetailSource, serverUrl, serverKind } = resolveDetailServerContext();
            const posterUrl = posterImageFor(item, serverUrl, serverKind);
            const backdropUrl = resolveBackdropImageUrl(serverUrl, item, 1920, serverKind);
            const logoUrl = resolveLogoImageUrl(serverUrl, item, 800, serverKind);

            const allEps = detailEpisodes();
            const {
              seasonNumbers,
              activeSeason,
              seasonEpisodes: seasonEps,
              activeEpisode,
            } = resolveInitialEpisodeSelection(
              allEps,
              detailFocusEpisodeId(),
              selectedSeason(),
              selectedEpisodeId(),
            );
            const playableTarget = activeEpisode ?? item;

            const fallbackServer = activeServer();
            const effectiveSource: SourceIdentity = currentDetailSource ?? {
              sourceId: fallbackServer?.id ?? "unknown",
              sourceName: fallbackServer?.name ?? "",
              serverKind,
              userId: fallbackServer?.userId ?? "",
            };

            const workKey = computeWorkMergeKey({
              id: playableTarget.Id,
              title: playableTarget.Name,
              kind:
                playableTarget.Type === "Episode"
                  ? "episode"
                  : playableTarget.Type === "Series"
                    ? "series"
                    : playableTarget.Type === "Movie"
                      ? "movie"
                      : "other",
              series: playableTarget.SeriesName ?? (activeEpisode ? item.Name : undefined),
              season: activeEpisode ? playableTarget.ParentIndexNumber : undefined,
              episode: activeEpisode ? playableTarget.IndexNumber : undefined,
              year: playableTarget.ProductionYear ?? item.ProductionYear,
              sourceId: effectiveSource.sourceId,
              userId: effectiveSource.userId,
              providerIds: playableTarget.ProviderIds ?? item.ProviderIds,
              image: () => null,
            });
            const canPinWork = !isWeakMergeKey(workKey);
            const pinnedRef = canPinWork ? getPinnedWorkVersion(workKey) : null;

            const crossCandidates = collectCrossServerCandidates({
              primarySource: effectiveSource,
              primaryItem: item,
              activeEpisode,
              peers: detailPeerEntries(),
            });
            const rawCandidates = crossCandidates.candidates;

            const lastPlayedRef = crossCandidates.matchedTargets.reduce<
              ReturnType<typeof getLastPlayedItemVersion>
            >((latest, entry) => {
              const ref = getLastPlayedItemVersion({
                sourceId: entry.source.sourceId,
                userId: entry.source.userId,
                itemId: entry.item.Id,
              });
              if (!ref) return latest;
              if (!latest || ref.updatedAt > latest.updatedAt) return ref;
              return latest;
            }, null);

            const throughputMbpsBySource: Record<string, ThroughputSample> = {};
            for (const srv of savedServers()) {
              const route = resolveActiveRoute(srv);
              const metrics = getRouteMetrics(srv.id, route.id);
              if (metrics?.throughputMbps && metrics.lastCheckedAt) {
                throughputMbpsBySource[srv.id] = {
                  mbps: metrics.throughputMbps,
                  sampledAt: metrics.lastCheckedAt,
                };
              }
            }

            const explicitKey =
              selectedCandidateKey() && rawCandidates.some((c) => c.key === selectedCandidateKey())
                ? selectedCandidateKey()
                : null;
            const sourceOrder = savedServers().map((s) => s.id);
            const resumeTicks = playableTarget.UserData?.PlaybackPositionTicks ?? 0;

            const decision = evaluateVersionDecision(rawCandidates, {
              mode: playbackVersionMode(),
              intent: resumeTicks > 0 ? "resume" : "fromStart",
              explicitKey,
              pinnedRef,
              lastPlayedRef,
              sourceOrder,
              throughputMbpsBySource,
            });
            const fromStartDecision =
              resumeTicks > 0
                ? evaluateVersionDecision(rawCandidates, {
                    mode: playbackVersionMode(),
                    intent: "fromStart",
                    explicitKey,
                    pinnedRef,
                    lastPlayedRef,
                    sourceOrder,
                    throughputMbpsBySource,
                  })
                : decision;

            const selectedTarget = decision.selected
              ? (crossCandidates.targetByKey.get(decision.selected.candidate.key) ?? null)
              : null;
            const activeSource = selectedTarget?.mediaSource ?? null;
            const streams = activeSource?.MediaStreams ?? [];
            const videoStream = streams.find((s) => s.Type === "Video");
            const audioStreams = streams.filter((s) => s.Type === "Audio");
            const subStreams = streams.filter((s) => s.Type === "Subtitle");
            const primaryAudio = audioStreams.find((a) => a.IsDefault) ?? audioStreams[0];

            const sourceOptions = decision.candidates.map((ev) => {
              const cand = ev.candidate;
              const title = crossCandidates.hasMultipleServers
                ? [cand.source.sourceName, cand.label].filter(Boolean).join(" · ")
                : cand.label;
              return {
                value: cand.key,
                title: title || t("detail.defaultSource"),
              };
            });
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

            const defaultAudioVal =
              decision.selected?.recommendedAudioIndex !== undefined
                ? String(decision.selected.recommendedAudioIndex)
                : (audioOptions[0]?.value ?? null);
            const defaultSubVal =
              decision.selected?.recommendedSubtitleIndex !== undefined
                ? String(decision.selected.recommendedSubtitleIndex)
                : (subOptions[1]?.value ?? "off");

            const actors = (item.People ?? []).filter((p) => p.Type === "Actor").slice(0, 18);
            const directors = (item.People ?? [])
              .filter((p) => p.Type === "Director")
              .map((p) => p.Name)
              .slice(0, 4)
              .join(" / ");
            const studios = (item.Studios ?? []).map((s) => s.Name).slice(0, 4);
            const externalLinks = item.ExternalUrls ?? [];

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

            const playWithSelection = (fromStart: boolean) => {
              const targetDecision = fromStart ? fromStartDecision : decision;
              const targetSelected = targetDecision.selected;
              const resolvedTarget = targetSelected
                ? (crossCandidates.targetByKey.get(targetSelected.candidate.key) ?? null)
                : null;
              props.onPlayItem(resolvedTarget?.item ?? playableTarget, {
                sourceId: targetSelected?.candidate.mediaSourceId ?? activeSource?.Id,
                audioIndex: selectedAudioIdx()
                  ? Number(selectedAudioIdx())
                  : targetSelected?.recommendedAudioIndex,
                subtitleIndex:
                  selectedSubIdx() === "off"
                    ? ("off" as const)
                    : selectedSubIdx()
                      ? Number(selectedSubIdx())
                      : targetSelected?.recommendedSubtitleIndex,
                fromStart,
                targetSource: resolvedTarget?.source ?? currentDetailSource ?? undefined,
              });
            };

            const bandwidthLabel = (status: BandwidthStatus): string => {
              if (status === "sufficient") return t("detail.bandwidthSufficient");
              if (status === "risk") return t("detail.bandwidthRisk");
              return t("detail.bandwidthUnknown");
            };

            const originLabel = (origin: VersionSelectionOrigin): string => {
              if (origin === "pinned") return t("detail.versionPinned");
              if (origin === "resume-last-played") return t("detail.versionLastPlayed");
              if (origin === "explicit") return t("detail.versionExplicit");
              if (origin === "recommended") return t("detail.versionRecommended");
              return "";
            };

            const unavailableInfo = playerSourceUnavailable();
            const showUnavailableNotice = Boolean(
              unavailableInfo &&
                (!playerCurrentItem() || playerCurrentItem()?.Id === playableTarget.Id),
            );
            const showCompareToggle =
              decision.candidates.length > 1 ||
              (multiServerBrowseEnabled() && detailMergedSources().length > 1);
            const isCompareOpen =
              compareExpanded() !== null ? compareExpanded()! : decision.shouldPromptCompare;

            return (
              <View style={{ width: "100%", gap: 36 }}>
                {/* Full-bleed Backdrop Hero under overlaid FloatingNav */}
                <View
                  class="bg-background"
                  style={{
                    width: "100%",
                    minHeight: heroBannerHeight(windowSize().height),
                    position: "relative",
                    justifyContent: "flex-end",
                    overflow: "hidden",
                  }}
                >
                  {backdropUrl ? (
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
                      <Image
                        src={backdropUrl}
                        class="object-cover"
                        style={detailHeroBackdropStyle}
                      />
                    </View>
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
                            onPress={() => playWithSelection(false)}
                          />
                          {resumeTicks > 0 ? (
                            <Button
                              label={t("detail.playFromStart")}
                              variant="secondary"
                              onPress={() => playWithSelection(true)}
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
                                    selectedCandidateKey.set(null);
                                    selectedAudioIdx.set(null);
                                    selectedSubIdx.set(null);
                                    void openMergedSourceInDetail(src);
                                  }
                                }}
                              />
                            );
                          })}
                        </View>
                      </View>
                    ) : null}

                    {rawCandidates.length > 0 ? (
                      <View style={{ gap: 8, maxWidth: 960 }}>
                        {showUnavailableNotice ? (
                          <View class="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2">
                            <Text class="text-xs text-destructive">
                              {t("detail.sourceUnavailableNotice")}
                            </Text>
                          </View>
                        ) : null}

                        {decision.status === "conflict" ? (
                          <View class="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2">
                            <Text class="text-xs text-destructive">
                              {t("detail.versionConflictNotice", {
                                reasons: decision.conflicts.join(", "),
                              })}
                            </Text>
                          </View>
                        ) : null}

                        <View class="flex-row items-center justify-between gap-3">
                          {activeEpisode ? (
                            <Text class="text-xs text-foreground/75">
                              {t("detail.currentEpisode", {
                                episode: activeEpTag ? `${activeEpTag} · ` : "",
                                name: activeEpisode.Name,
                              })}
                            </Text>
                          ) : (
                            <View />
                          )}
                          <View class="flex-row items-center gap-2">
                            {decision.selected ? (
                              <Text class="text-xs text-foreground/70">
                                {[
                                  originLabel(decision.selectionOrigin),
                                  bandwidthLabel(decision.selected.bandwidthStatus),
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </Text>
                            ) : null}
                            {showCompareToggle ? (
                              <Button
                                label={t("detail.compareVersions", {
                                  count: decision.candidates.length,
                                })}
                                size="sm"
                                variant="outline"
                                onPress={() => compareExpanded.set(!isCompareOpen)}
                              />
                            ) : null}
                          </View>
                        </View>

                        <View class="w-full min-w-0 flex-row gap-4">
                          <View class="min-w-0 overflow-hidden gap-1" style={{ flex: 1.4, minWidth: 0 }}>
                            <Text class="text-foreground/80 text-xs line-clamp-1">
                              {t("detail.versionVideoTrack")}
                            </Text>
                            <Select
                              class="w-full min-w-0"
                              items={sourceOptions}
                              value={decision.selected?.candidate.key ?? null}
                              size="sm"
                              placeholder={t("detail.chooseVersion")}
                              onValueChange={(e) => {
                                selectedCandidateKey.set(e.value);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
                            />
                          </View>
                          <View class="min-w-0 overflow-hidden gap-1" style={{ flex: 1, minWidth: 0 }}>
                            <Text class="text-foreground/80 text-xs line-clamp-1">
                              {t("detail.audioTrack")}
                            </Text>
                            <Select
                              class="w-full min-w-0"
                              items={audioOptions}
                              value={selectedAudioIdx() ?? defaultAudioVal}
                              size="sm"
                              placeholder={t("detail.defaultAudioTrack")}
                              onValueChange={(e) => selectedAudioIdx.set(e.value)}
                            />
                          </View>
                          <View class="min-w-0 overflow-hidden gap-1" style={{ flex: 1, minWidth: 0 }}>
                            <Text class="text-foreground/80 text-xs line-clamp-1">
                              {t("detail.subtitleTrack")}
                            </Text>
                            <Select
                              class="w-full min-w-0"
                              items={subOptions}
                              value={selectedSubIdx() ?? defaultSubVal}
                              size="sm"
                              placeholder={t("detail.defaultSubtitleTrack")}
                              onValueChange={(e) => selectedSubIdx.set(e.value)}
                            />
                          </View>
                        </View>

                        {showCompareToggle ? (
                          <MotionDialog
                            open={isCompareOpen}
                            label={t("detail.compareVersions", {
                              count: decision.candidates.length,
                            })}
                            onOpenChange={(open) => compareExpanded.set(open)}
                          >
                            <View
                              class="w-full max-w-2xl rounded-xl border border-border bg-card p-6 gap-4 shadow-lg"
                              style={{ ...compareDialogMotion.style(), pointerEvents: "auto" }}
                            >
                              <View class="flex-row items-center justify-between gap-3">
                                <View class="flex-1 min-w-0 gap-0.5">
                                  <Text class="text-foreground font-semibold text-base line-clamp-1">
                                    {t("detail.compareVersions", {
                                      count: decision.candidates.length,
                                    })}
                                  </Text>
                                  <Text class="text-muted-foreground text-xs line-clamp-1">
                                    {playableTarget.Name}
                                  </Text>
                                </View>
                                <Button
                                  icon="x"
                                  size="icon-sm"
                                  variant="ghost"
                                  accessibilityLabel={t("common.close")}
                                  onPress={() => compareExpanded.set(false)}
                                />
                              </View>

                              <Scroll class="max-h-96" smoothWheel>
                                <View class="gap-2 pr-1">
                                  {decision.candidates.map((ev) => {
                                    const cand = ev.candidate;
                                    const isSelected = decision.selected?.candidate.key === cand.key;
                                    const isPinned = Boolean(
                                      pinnedRef &&
                                        pinnedRef.sourceId === cand.source.sourceId &&
                                        pinnedRef.userId === cand.source.userId &&
                                        pinnedRef.itemId === cand.itemId &&
                                        pinnedRef.mediaSourceId === cand.mediaSourceId,
                                    );
                                    const videoSpec = [
                                      cand.video?.height ? `${cand.video.height}p` : "",
                                      cand.video?.dolbyVisionProfile
                                        ? `DV ${cand.video.dolbyVisionProfile}`
                                        : (cand.video?.videoRange ?? ""),
                                      cand.video?.codec?.toUpperCase() ?? "",
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                    const primaryCandAudio =
                                      cand.audioTracks.find((a) => a.isDefault) ?? cand.audioTracks[0];
                                    const audioSpec = primaryCandAudio
                                      ? [
                                          primaryCandAudio.codec?.toUpperCase() ?? "",
                                          primaryCandAudio.channels
                                            ? `${primaryCandAudio.channels}ch`
                                            : "",
                                          primaryCandAudio.language ?? "",
                                        ]
                                          .filter(Boolean)
                                          .join(" ")
                                      : "";
                                    const bitrateText = cand.totalBitrateMbps
                                      ? `${cand.totalBitrateMbps.toFixed(1)} Mbps`
                                      : "";

                                    return (
                                      <View
                                        class={
                                          isSelected
                                            ? "rounded-md border border-primary bg-muted/40 p-3 gap-1.5"
                                            : "rounded-md border border-border/60 p-3 gap-1.5"
                                        }
                                      >
                                        <View class="flex-row items-center justify-between gap-2">
                                          <View class="flex-1 min-w-0 gap-0.5">
                                            <Text class="text-xs font-medium text-foreground line-clamp-1">
                                              {[cand.source.sourceName, cand.label]
                                                .filter(Boolean)
                                                .join(" · ")}
                                            </Text>
                                            <Text class="text-xs text-muted-foreground line-clamp-1">
                                              {[
                                                videoSpec,
                                                audioSpec,
                                                bitrateText,
                                                bandwidthLabel(ev.bandwidthStatus),
                                              ]
                                                .filter(Boolean)
                                                .join(" · ")}
                                            </Text>
                                            {ev.constraintFailures.length > 0 ? (
                                              <Text class="text-xs text-destructive">
                                                {ev.constraintFailures.join(", ")}
                                              </Text>
                                            ) : null}
                                          </View>
                                          <View class="flex-row items-center gap-1.5 shrink-0">
                                            <Button
                                              label={
                                                isSelected
                                                  ? t("detail.selectedVersion")
                                                  : t("detail.selectVersion")
                                              }
                                              size="sm"
                                              variant={isSelected ? "secondary" : "outline"}
                                              disabled={!ev.eligible || isSelected}
                                              onPress={() => {
                                                selectedCandidateKey.set(cand.key);
                                                selectedAudioIdx.set(null);
                                                selectedSubIdx.set(null);
                                              }}
                                            />
                                            <Button
                                              label={
                                                isPinned
                                                  ? t("detail.unpinVersion")
                                                  : t("detail.pinVersion")
                                              }
                                              size="sm"
                                              variant={isPinned ? "default" : "ghost"}
                                              disabled={!canPinWork}
                                              onPress={() => {
                                                if (isPinned) {
                                                  if (clearPinnedWorkVersion(workKey)) {
                                                    toast(t("detail.versionUnpinnedToast"));
                                                  }
                                                } else {
                                                  const ok = setPinnedWorkVersion(workKey, {
                                                    sourceId: cand.source.sourceId,
                                                    userId: cand.source.userId,
                                                    serverKind: cand.source.serverKind,
                                                    itemId: cand.itemId,
                                                    mediaSourceId: cand.mediaSourceId,
                                                  });
                                                  if (ok) {
                                                    toast(t("detail.versionPinnedToast"));
                                                  }
                                                }
                                              }}
                                            />
                                          </View>
                                        </View>
                                      </View>
                                    );
                                  })}
                                </View>
                              </Scroll>

                              {!canPinWork ? (
                                <Text class="text-xs text-muted-foreground">
                                  {t("detail.versionPinWeakHint")}
                                </Text>
                              ) : null}
                            </View>
                          </MotionDialog>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                </View>

                {/* Two-column body: main media shelves on left, clean borderless specs/credits/trackers on right */}
                <View class="w-full flex-row items-start px-8 gap-8">
                  <View class="flex-1 min-w-0 gap-8">
                    {/* Episodes shelf (Tsukimi-style horizontal 16:9 cards + season selector) */}
                    {allEps.length > 0 ? (
                      <HorizontalShelf
                        title={t("detail.episodesCount", { count: seasonEps.length })}
                        cardWidth={mediaLayout.poster.episode}
                        action={
                          seasonNumbers.length > 1 ? (
                            <SeasonSelector
                              seasons={seasonNumbers}
                              activeSeason={activeSeason}
                              onSelectSeason={(num) => {
                                selectedSeason.set(num);
                                selectedEpisodeId.set(null);
                                selectedCandidateKey.set(null);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
                            />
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
                                selectedCandidateKey.set(null);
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

                                {isSelected ? (
                                  <View class="absolute top-2 left-2 rounded-xs bg-primary px-2 py-0.5">
                                    <Text class="text-primary-foreground text-xs font-semibold">
                                      {epLabel || t("detail.selectedVersion")}
                                    </Text>
                                  </View>
                                ) : null}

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

                              <View class="gap-1">
                                <View class="flex-row items-center justify-between gap-2">
                                  <Text
                                    class="text-foreground font-medium line-clamp-1 flex-1"
                                    style={{ fontSize: 13 }}
                                  >
                                    {epLabel ? `${epLabel} · ` : ""}
                                    {ep.Name}
                                  </Text>
                                  <Text class="text-muted-foreground text-xs tabular-nums">
                                    {[epPlayed ? t("detail.played") : "", formatRuntimeTicks(ep.RunTimeTicks)]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </Text>
                                </View>
                                {ep.Overview ? (
                                  <Text class="text-muted-foreground text-xs line-clamp-2">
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
                    class="border-l border-border pl-8 gap-6"
                    style={{ width: 300 }}
                  >
                    {activeSource ? (
                      <View class="gap-3">
                        <Text class="text-muted-foreground font-semibold text-xs">
                          {t("detail.mediaSpecs")}
                        </Text>
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.file")}
                          </Text>
                          <Text class="text-foreground text-xs text-right tabular-nums">
                            {[
                              activeSource.Container?.toUpperCase(),
                              formatFileSizeBytes(activeSource.Size),
                            ]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </Text>
                        </View>
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.video")}
                          </Text>
                          <Text class="text-foreground text-xs text-right tabular-nums line-clamp-1">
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
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.dynamicRange")}
                          </Text>
                          <Text class="text-foreground text-xs text-right">
                            {videoStream?.VideoRange ?? "SDR"}
                          </Text>
                        </View>
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.bitrate")}
                          </Text>
                          <Text class="text-foreground text-xs text-right tabular-nums">
                            {formatBitrateMbps(activeSource.Bitrate) || "—"}
                          </Text>
                        </View>
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.audio")}
                          </Text>
                          <Text class="text-foreground text-xs text-right line-clamp-1">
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
                        <View class="flex-row justify-between gap-3">
                          <Text class="text-muted-foreground text-xs">
                            {t("detail.subtitleTrack")}
                          </Text>
                          <Text class="text-foreground text-xs text-right tabular-nums">
                            {subStreams.length > 0 ? t("detail.trackCount", { count: subStreams.length }) : t("detail.none")}
                          </Text>
                        </View>
                      </View>
                    ) : null}

                    {activeSource ? <Separator /> : null}

                    <View class="gap-3">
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
