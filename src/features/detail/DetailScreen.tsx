import { contentMotion, detailHeroBackdropStyle, dialogPanelMotion, favoriteAccentMotion, reducedMotion, scrollHeroMotion, staggeredReveal, transition } from "../../theme/motion";
import { heroBannerHeight, notifyPageScroll, uiLayout } from "../../theme/layout";
import { MotionDialog } from "../../components/MotionDialog";
import { MotionPopover } from "../../components/MotionPopover";
import { t } from "nsh/i18n";
import { sources as sourceAdapters } from "../../sources";
import type { MergedWorkSource, SourceIdentity } from "../../sources/catalog";
import { similarCards } from "../media/catalog";
import { mediaLayout } from "../../theme/media";
import { batch, computed, Image, Scroll, Text, View, createAnimatedValue, signal, windowSize, type AnimatedValue } from "nsh";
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
  mergeSeriesEpisodesUnion,
  type BandwidthStatus,
  type ThroughputSample,
  type VersionSelectionOrigin,
} from "./versionDecision";
import {
  collectCrossServerCandidates,
  resolveSelectedPlaybackTarget,
  type CrossServerCandidatesResult,
} from "./crossServerVersions";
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
  type TrackerSourceIdentity,
} from "../../lib/trackers/store";
import {
  detailActions,
  detailEpisodes,
  detailEpisodesError,
  detailEpisodesLoading,
  detailFocusEpisodeId,
  detailItem,
  detailMergedSources,
  detailPeerEntries,
  detailSimilarError,
  detailSimilarLoading,
  detailSource,
  openMergedSourceInDetail,
  resolvePlayableDetailTarget,
  retryDetailEpisodes,
  retryDetailSimilar,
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

function bandwidthLabel(status: BandwidthStatus): string {
  if (status === "sufficient") return t("detail.bandwidthSufficient");
  if (status === "risk") return t("detail.bandwidthRisk");
  return t("detail.bandwidthUnknown");
}

function originLabel(origin: VersionSelectionOrigin): string {
  if (origin === "pinned") return t("detail.versionPinned");
  if (origin === "resume-last-played") return t("detail.versionLastPlayed");
  if (origin === "explicit") return t("detail.versionExplicit");
  if (origin === "recommended") return t("detail.versionRecommended");
  return "";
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
  let lastScrolled = false;

  const detailTrackerSource = (): TrackerSourceIdentity | undefined => {
    const src = detailSource();
    return src ? { sourceId: src.sourceId, userId: src.userId } : undefined;
  };

  async function handleTrackerSearch(trackerId: TrackerId) {
    const q = bindSearchQuery().trim();
    const target = binding();
    const source = detailTrackerSource();
    if (!q || !target || target.id !== trackerId || !source) return;
    const version = ++searchVersion;
    const current = () => searchVersion === version && target === binding() &&
      target.context === detailTrackerContext() &&
      detailTrackerSource()?.sourceId === source.sourceId &&
      detailTrackerSource()?.userId === source.userId;
    bindSearching.set(true);
    try {
      const results = await searchTrackerForItem(trackerId, q, undefined, source);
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

  const hasDetail = computed(() => !showDetailSkeleton() && detailItem() !== null);
  const serverCtx = computed(() => resolveDetailServerContext());
  const posterUrl = computed(() => {
    const item = detailItem();
    if (!item) return null;
    const { serverUrl, serverKind } = serverCtx();
    return posterImageFor(item, serverUrl, serverKind);
  });
  const backdropUrl = computed(() => {
    const item = detailItem();
    if (!item) return null;
    const { serverUrl, serverKind } = serverCtx();
    return resolveBackdropImageUrl(serverUrl, item, 1920, serverKind);
  });
  const logoUrl = computed(() => {
    const item = detailItem();
    if (!item) return null;
    const { serverUrl, serverKind } = serverCtx();
    return resolveLogoImageUrl(serverUrl, item, 800, serverKind);
  });

  const effectiveSource = computed<SourceIdentity>(() => {
    const { src, serverKind } = serverCtx();
    if (src) return src;
    const fallbackServer = activeServer();
    return {
      sourceId: fallbackServer?.id ?? "unknown",
      sourceName: fallbackServer?.name ?? "",
      serverKind,
      userId: fallbackServer?.userId ?? "",
    };
  });

  const episodeDisplayEntries = computed(() => {
    const primarySource = effectiveSource();
    const bundles: Array<{ source: SourceIdentity; episodes: EmbyMediaItem[] }> = [];
    if (detailEpisodes().length > 0) {
      bundles.push({ source: primarySource, episodes: detailEpisodes() });
    }
    for (const peer of detailPeerEntries()) {
      if (peer.item.Type === "Series" && peer.episodes.length > 0) {
        bundles.push({ source: peer.source, episodes: peer.episodes });
      }
    }
    if (bundles.length === 0) return [];
    return mergeSeriesEpisodesUnion(bundles).map((unified) => {
      const candidate =
        unified.candidatesBySource.find(
          (entry) =>
            entry.source.sourceId === primarySource.sourceId &&
            entry.source.userId === primarySource.userId,
        ) ?? unified.candidatesBySource[0]!;
      return { unified, source: candidate.source, item: candidate.item };
    });
  });

  const displayEpisodes = computed(() => episodeDisplayEntries().map((entry) => entry.item));

  const mappedFocusEpisodeId = computed(() => {
    const focus = detailFocusEpisodeId();
    if (!focus) return null;
    const entry = episodeDisplayEntries().find((candidate) =>
      candidate.unified.candidatesBySource.some((source) => source.item.Id === focus),
    );
    return entry?.item.Id ?? focus;
  });

  const episodeSelection = computed(() =>
    resolveInitialEpisodeSelection(
      displayEpisodes(),
      mappedFocusEpisodeId(),
      selectedSeason(),
      selectedEpisodeId(),
    ),
  );

  const activeEpisodeEntry = computed(() => {
    const active = episodeSelection().activeEpisode;
    if (!active) return null;
    return (
      episodeDisplayEntries().find((entry) => entry.item === active) ??
      episodeDisplayEntries().find((entry) => entry.item.Id === active.Id) ??
      null
    );
  });

  const playableTarget = computed(
    () => activeEpisodeEntry()?.item ?? episodeSelection().activeEpisode ?? detailItem(),
  );

  const workKey = computed(() => {
    const item = detailItem();
    const target = playableTarget();
    if (!item || !target) return "";
    const activeEpisode = episodeSelection().activeEpisode;
    const eff = effectiveSource();
    return computeWorkMergeKey({
      id: target.Id,
      title: target.Name,
      kind:
        target.Type === "Episode"
          ? "episode"
          : target.Type === "Series"
            ? "series"
            : target.Type === "Movie"
              ? "movie"
              : "other",
      series: target.SeriesName ?? (activeEpisode ? item.Name : undefined),
      season: activeEpisode ? target.ParentIndexNumber : undefined,
      episode: activeEpisode ? target.IndexNumber : undefined,
      year: target.ProductionYear ?? item.ProductionYear,
      sourceId: eff.sourceId,
      userId: eff.userId,
      providerIds: target.ProviderIds ?? item.ProviderIds,
      image: () => null,
    });
  });

  const canPinWork = computed(() => {
    const key = workKey();
    return Boolean(key) && !isWeakMergeKey(key);
  });

  const pinnedRef = computed(() => (canPinWork() ? getPinnedWorkVersion(workKey()) : null));

  const crossCandidates = computed<CrossServerCandidatesResult>(() => {
    const item = detailItem();
    if (!item) {
      return {
        candidates: [],
        matchedTargets: [],
        targetByKey: new Map(),
        hasMultipleServers: false,
      };
    }
    const activeEntry = activeEpisodeEntry();
    return collectCrossServerCandidates({
      primarySource: effectiveSource(),
      primaryItem: item,
      activeEpisode: activeEntry?.item ?? episodeSelection().activeEpisode,
      activeEpisodeTargets: activeEntry
        ? activeEntry.unified.candidatesBySource.map((candidate) => ({
            source: candidate.source,
            item: candidate.item,
          }))
        : undefined,
      primaryEpisodes: detailEpisodes(),
      peers: detailPeerEntries(),
    });
  });

  const versionEval = computed(() => {
    const cross = crossCandidates();
    const rawCandidates = cross.candidates;
    const target = playableTarget();
    const lastPlayedRef = cross.matchedTargets.reduce<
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

    const servers = savedServers();
    const throughputMbpsBySource: Record<string, ThroughputSample> = {};
    for (const srv of servers) {
      const route = resolveActiveRoute(srv);
      const metrics = getRouteMetrics(srv.id, route.id);
      if (metrics?.throughputMbps && metrics.lastCheckedAt) {
        throughputMbpsBySource[srv.id] = {
          mbps: metrics.throughputMbps,
          sampledAt: metrics.lastCheckedAt,
        };
      }
    }

    const selKey = selectedCandidateKey();
    const explicitKey =
      selKey && rawCandidates.some((c) => c.key === selKey) ? selKey : null;
    const sourceOrder = servers.map((s) => s.id);
    const primaryResumeTicks = target?.UserData?.PlaybackPositionTicks ?? 0;

    const decision = evaluateVersionDecision(rawCandidates, {
      mode: playbackVersionMode(),
      intent: primaryResumeTicks > 0 ? "resume" : "fromStart",
      explicitKey,
      pinnedRef: pinnedRef(),
      lastPlayedRef,
      sourceOrder,
      throughputMbpsBySource,
    });
    const selectedPlayback = resolveSelectedPlaybackTarget(cross, decision, target);
    return {
      decision,
      selectedTarget: selectedPlayback.source
        ? { source: selectedPlayback.source }
        : null,
      selectedItem: selectedPlayback.item,
      resumeTicks: selectedPlayback.resumeTicks,
    };
  });

  const mediaStreams = computed(() => {
    const cross = crossCandidates();
    const { decision } = versionEval();
    const selectedTarget = decision.selected
      ? (cross.targetByKey.get(decision.selected.candidate.key) ?? null)
      : null;
    const activeSource = selectedTarget?.mediaSource ?? null;
    const streams = activeSource?.MediaStreams ?? [];
    const videoStream = streams.find((s) => s.Type === "Video");
    const audioStreams = streams.filter((s) => s.Type === "Audio");
    const subStreams = streams.filter((s) => s.Type === "Subtitle");
    const primaryAudio = audioStreams.find((a) => a.IsDefault) ?? audioStreams[0];

    const sourceOptions = decision.candidates.map((ev) => {
      const cand = ev.candidate;
      const title = cross.hasMultipleServers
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

    return {
      activeSource,
      videoStream,
      audioStreams,
      subStreams,
      primaryAudio,
      sourceOptions,
      audioOptions,
      subOptions,
      defaultAudioVal,
      defaultSubVal,
    };
  });

  const credits = computed(() => {
    const item = detailItem();
    if (!item) {
      return {
        actors: [] as NonNullable<EmbyMediaItem["People"]>,
        directors: "",
        studios: [] as string[],
        externalLinks: [] as NonNullable<EmbyMediaItem["ExternalUrls"]>,
      };
    }
    const actors = (item.People ?? []).filter((p) => p.Type === "Actor").slice(0, 18);
    const directors = (item.People ?? [])
      .filter((p) => p.Type === "Director")
      .map((p) => p.Name)
      .slice(0, 4)
      .join(" / ");
    const studios = (item.Studios ?? []).map((s) => s.Name).slice(0, 4);
    const externalLinks = item.ExternalUrls ?? [];
    return { actors, directors, studios, externalLinks };
  });

  const metaItems = computed(() => {
    const item = detailItem();
    const target = playableTarget();
    if (!item || !target) return [] as string[];
    const parts: string[] = [];
    if (item.CommunityRating) parts.push(`★ ${item.CommunityRating.toFixed(1)}`);
    if (item.PremiereDate) parts.push(item.PremiereDate.slice(0, 10));
    else if (item.ProductionYear) parts.push(String(item.ProductionYear));
    const runtime = formatRuntimeTicks(target.RunTimeTicks ?? item.RunTimeTicks);
    if (runtime) parts.push(runtime);
    if (item.OfficialRating) parts.push(item.OfficialRating);
    return parts;
  });

  const activeEpTag = computed(() => {
    const selected = versionEval().selectedItem;
    const ep = selected?.Type === "Episode" ? selected : episodeSelection().activeEpisode;
    return ep?.IndexNumber ? `E${String(ep.IndexNumber).padStart(2, "0")}` : "";
  });

  const showUnavailableNotice = computed(() => {
    const unavailableInfo = playerSourceUnavailable();
    const target = playableTarget();
    return Boolean(
      unavailableInfo &&
        target &&
        (!playerCurrentItem() || playerCurrentItem()?.Id === target.Id),
    );
  });

  const showCompareToggle = computed(
    () =>
      versionEval().decision.candidates.length > 1 ||
      (multiServerBrowseEnabled() && detailMergedSources().length > 1),
  );

  const isCompareOpen = computed(() =>
    compareExpanded() !== null ? compareExpanded()! : versionEval().decision.shouldPromptCompare,
  );

  const playWithSelection = (fromStart: boolean) => {
    const resolvedPlayable = resolvePlayableDetailTarget(
      detailItem(),
      activeEpisodeEntry()?.item ?? episodeSelection().activeEpisode,
    );
    if (!resolvedPlayable) {
      toast(detailEpisodesError() ?? t("player.noEpisodes"));
      return;
    }
    const { decision, selectedTarget, selectedItem } = versionEval();
    const target = selectedItem ?? resolvedPlayable;
    const targetSelected = decision.selected;
    props.onPlayItem(target, {
      sourceId: targetSelected?.candidate.mediaSourceId ?? mediaStreams().activeSource?.Id,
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
      targetSource:
        selectedTarget?.source ??
        activeEpisodeEntry()?.source ??
        serverCtx().src ??
        undefined,
    });
  };

  return (
    <Scroll
      style={{ flex: 1, ...entrance }}
      contentStyle={{ width: "100%" }}
      smoothWheel
      scrollValue={scrollY}
      onScroll={(e) => {
        notifyPageScroll();
        const nextScrolled = e.offset.y > uiLayout.scrollThreshold;
        if (nextScrolled !== lastScrolled) {
          lastScrolled = nextScrolled;
          props.onScrolledChange?.(nextScrolled);
        }
      }}
    >
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        <If when={hasDetail()} else={<DetailSkeleton />}>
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
              {backdropUrl() ? (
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
                    src={backdropUrl()!}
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
                  backgroundImage: uiLayout.heroScrim.detailBg,
                  maskImage: uiLayout.heroScrim.mask,
                }}
              />

              <View class="px-8 pt-24 pb-10" style={{ width: "100%", gap: uiLayout.heroScrim.rowGap }}>
                <View style={{ flexDirection: "row", gap: uiLayout.detail.heroRowGap, alignItems: "flex-end" }}>
                  <View
                    class="rounded-md bg-card overflow-hidden"
                    style={{ width: uiLayout.detail.posterWidth, height: uiLayout.detail.posterHeight }}
                    {...posterTransition(matchingPoster(posterUrl()), "enter")}
                  >
                    {posterUrl() ? (
                      <Image
                        src={posterUrl()!}
                        class="object-cover"
                        style={{ width: uiLayout.detail.posterWidth, height: uiLayout.detail.posterHeight }}
                      />
                    ) : (
                      <View style={{ flex: 1, padding: 14, justifyContent: "flex-end" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.metaSize }}>
                          {detailItem()?.Name ?? ""}
                        </Text>
                      </View>
                    )}
                  </View>

                  <View style={{ flex: 1, gap: 10 }}>
                    <View style={reveal.group(0)}>
                      <MediaTitleLogo
                        variant="detail"
                        logoUrl={logoUrl()}
                        title={detailItem()?.Name ?? ""}
                        originalTitle={
                          detailItem()?.OriginalTitle && detailItem()?.OriginalTitle !== detailItem()?.Name
                            ? detailItem()!.OriginalTitle
                            : undefined
                        }
                      />
                    </View>

                    <View class="gap-2.5" style={reveal.group(1)}>
                      {metaItems().length > 0 ? (
                        <Text class="text-foreground/80" style={{ fontSize: uiLayout.detail.metaSize }}>
                          {metaItems().join("  ·  ")}
                        </Text>
                      ) : null}

                      {detailItem()?.Overview ? (
                        <Text
                          class="text-foreground/75 line-clamp-3"
                          style={{
                            fontSize: uiLayout.detail.overviewSize,
                            lineHeight: uiLayout.detail.overviewLineHeight,
                            maxWidth: uiLayout.detail.overviewMaxWidth,
                          }}
                        >
                          {detailItem()!.Overview}
                        </Text>
                      ) : null}
                    </View>

                    <View
                      style={{
                        ...reveal.group(2),
                        flexDirection: "row",
                        alignItems: "center",
                        gap: uiLayout.detail.actionsGap,
                        marginTop: uiLayout.detail.actionsMarginTop,
                      }}
                    >
                      <Button
                        label={
                          versionEval().resumeTicks > 0
                            ? activeEpTag()
                              ? t("detail.resumeWithEpisode", {
                                  episode: activeEpTag(),
                                  time: formatPositionTicks(versionEval().resumeTicks),
                                })
                              : t("detail.resume", { time: formatPositionTicks(versionEval().resumeTicks) })
                            : activeEpTag()
                              ? t("detail.playEpisode", { episode: activeEpTag() })
                              : t("detail.playNow")
                        }
                        variant="default"
                        onPress={() => playWithSelection(false)}
                      />
                      {versionEval().resumeTicks > 0 ? (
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
                            label={detailItem()?.UserData?.IsFavorite ? t("detail.favorited") : t("detail.favorite")}
                            icon="heart"
                            variant={detailItem()?.UserData?.IsFavorite ? "secondary" : "ghost"}
                            size="sm"
                            onPress={() => void handleToggleFavorite()}
                          />
                        </View>
                      ) : null}
                      {detailActions().played ? (
                        <Button
                          label={detailItem()?.UserData?.Played ? t("detail.played") : t("detail.markPlayed")}
                          icon="check"
                          variant={detailItem()?.UserData?.Played ? "secondary" : "ghost"}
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
                      <Each of={detailMergedSources()} key={(src) => `${src.sourceId}:${src.itemId}`}>
                        {(src) => {
                          const isCurrent = () => {
                            const currentSourceId = serverCtx().src?.sourceId ?? activeServer()?.id;
                            return currentSourceId === src().sourceId && detailItem()?.Id === src().itemId;
                          };
                          return (
                            <Button
                              style={transition()}
                              label={src().sourceName}
                              size="sm"
                              variant={isCurrent() ? "default" : "outline"}
                              onPress={() => {
                                if (!isCurrent()) {
                                  batch(() => {
                                    selectedCandidateKey.set(null);
                                    selectedAudioIdx.set(null);
                                    selectedSubIdx.set(null);
                                  });
                                  void openMergedSourceInDetail(src());
                                }
                              }}
                            />
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                ) : null}

                {crossCandidates().candidates.length > 0 ? (
                  <View style={{ gap: uiLayout.detail.versionsGap, maxWidth: uiLayout.detail.versionsMaxWidth }}>
                    {showUnavailableNotice() ? (
                      <View class="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2">
                        <Text class="text-xs text-destructive">
                          {t("detail.sourceUnavailableNotice")}
                        </Text>
                      </View>
                    ) : null}

                    {versionEval().decision.status === "conflict" ? (
                      <View class="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2">
                        <Text class="text-xs text-destructive">
                          {t("detail.versionConflictNotice", {
                            reasons: versionEval().decision.conflicts.join(", "),
                          })}
                        </Text>
                      </View>
                    ) : null}

                    <View class="flex-row items-center justify-between gap-3">
                      {episodeSelection().activeEpisode ? (
                        <Text class="text-xs text-foreground/75">
                          {t("detail.currentEpisode", {
                            episode: activeEpTag() ? `${activeEpTag()} · ` : "",
                            name: episodeSelection().activeEpisode!.Name,
                          })}
                        </Text>
                      ) : (
                        <View />
                      )}
                      <View class="flex-row items-center gap-2">
                        {versionEval().decision.selected ? (
                          <Text class="text-xs text-foreground/70">
                            {[
                              originLabel(versionEval().decision.selectionOrigin),
                              bandwidthLabel(versionEval().decision.selected!.bandwidthStatus),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Text>
                        ) : null}
                        {showCompareToggle() ? (
                          <Button
                            label={t("detail.compareVersions", {
                              count: versionEval().decision.candidates.length,
                            })}
                            size="sm"
                            variant="outline"
                            onPress={() => compareExpanded.set(!isCompareOpen())}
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
                          items={mediaStreams().sourceOptions}
                          value={versionEval().decision.selected?.candidate.key ?? null}
                          size="sm"
                          placeholder={t("detail.chooseVersion")}
                          onValueChange={(e) => {
                            batch(() => {
                              selectedCandidateKey.set(e.value);
                              selectedAudioIdx.set(null);
                              selectedSubIdx.set(null);
                            });
                          }}
                        />
                      </View>
                      <View class="min-w-0 overflow-hidden gap-1" style={{ flex: 1, minWidth: 0 }}>
                        <Text class="text-foreground/80 text-xs line-clamp-1">
                          {t("detail.audioTrack")}
                        </Text>
                        <Select
                          class="w-full min-w-0"
                          items={mediaStreams().audioOptions}
                          value={selectedAudioIdx() ?? mediaStreams().defaultAudioVal}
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
                          items={mediaStreams().subOptions}
                          value={selectedSubIdx() ?? mediaStreams().defaultSubVal}
                          size="sm"
                          placeholder={t("detail.defaultSubtitleTrack")}
                          onValueChange={(e) => selectedSubIdx.set(e.value)}
                        />
                      </View>
                    </View>

                    {showCompareToggle() ? (
                      <MotionDialog
                        open={isCompareOpen()}
                        label={t("detail.compareVersions", {
                          count: versionEval().decision.candidates.length,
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
                                  count: versionEval().decision.candidates.length,
                                })}
                              </Text>
                              <Text class="text-muted-foreground text-xs line-clamp-1">
                                {playableTarget()?.Name ?? ""}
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
                              <Each of={versionEval().decision.candidates} key={(ev) => ev.candidate.key}>
                                {(ev) => {
                                  const cand = () => ev().candidate;
                                  const isSelected = () =>
                                    versionEval().decision.selected?.candidate.key === cand().key;
                                  const isPinned = () => {
                                    const pin = pinnedRef();
                                    const c = cand();
                                    return Boolean(
                                      pin &&
                                        pin.sourceId === c.source.sourceId &&
                                        pin.userId === c.source.userId &&
                                        pin.itemId === c.itemId &&
                                        pin.mediaSourceId === c.mediaSourceId,
                                    );
                                  };
                                  const specLine = () => {
                                    const c = cand();
                                    const videoSpec = [
                                      c.video?.height ? `${c.video.height}p` : "",
                                      c.video?.dolbyVisionProfile
                                        ? `DV ${c.video.dolbyVisionProfile}`
                                        : (c.video?.videoRange ?? ""),
                                      c.video?.codec?.toUpperCase() ?? "",
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                    const primaryCandAudio =
                                      c.audioTracks.find((a) => a.isDefault) ?? c.audioTracks[0];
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
                                    const bitrateText = c.totalBitrateMbps
                                      ? `${c.totalBitrateMbps.toFixed(1)} Mbps`
                                      : "";
                                    return [
                                      videoSpec,
                                      audioSpec,
                                      bitrateText,
                                      bandwidthLabel(ev().bandwidthStatus),
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                  };

                                  return (
                                    <View
                                      class={
                                        isSelected()
                                          ? "rounded-md border border-primary bg-muted/40 p-3 gap-1.5"
                                          : "rounded-md border border-border/60 p-3 gap-1.5"
                                      }
                                    >
                                      <View class="flex-row items-center justify-between gap-2">
                                        <View class="flex-1 min-w-0 gap-0.5">
                                          <Text class="text-xs font-medium text-foreground line-clamp-1">
                                            {[cand().source.sourceName, cand().label]
                                              .filter(Boolean)
                                              .join(" · ")}
                                          </Text>
                                          <Text class="text-xs text-muted-foreground line-clamp-1">
                                            {specLine()}
                                          </Text>
                                          {ev().constraintFailures.length > 0 ? (
                                            <Text class="text-xs text-destructive">
                                              {ev().constraintFailures.join(", ")}
                                            </Text>
                                          ) : null}
                                        </View>
                                        <View class="flex-row items-center gap-1.5 shrink-0">
                                          <Button
                                            label={
                                              isSelected()
                                                ? t("detail.selectedVersion")
                                                : t("detail.selectVersion")
                                            }
                                            size="sm"
                                            variant={isSelected() ? "secondary" : "outline"}
                                            disabled={!ev().eligible || isSelected()}
                                            onPress={() => {
                                              batch(() => {
                                                selectedCandidateKey.set(cand().key);
                                                selectedAudioIdx.set(null);
                                                selectedSubIdx.set(null);
                                              });
                                            }}
                                          />
                                          <Button
                                            label={
                                              isPinned()
                                                ? t("detail.unpinVersion")
                                                : t("detail.pinVersion")
                                            }
                                            size="sm"
                                            variant={isPinned() ? "default" : "ghost"}
                                            disabled={!canPinWork()}
                                            onPress={() => {
                                              const c = cand();
                                              const wk = workKey();
                                              if (isPinned()) {
                                                if (clearPinnedWorkVersion(wk)) {
                                                  toast(t("detail.versionUnpinnedToast"));
                                                }
                                              } else {
                                                const ok = setPinnedWorkVersion(wk, {
                                                  sourceId: c.source.sourceId,
                                                  userId: c.source.userId,
                                                  serverKind: c.source.serverKind,
                                                  itemId: c.itemId,
                                                  mediaSourceId: c.mediaSourceId,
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
                                }}
                              </Each>
                            </View>
                          </Scroll>

                          {!canPinWork() ? (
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
                <If when={displayEpisodes().length > 0 || detailEpisodesLoading() || Boolean(detailEpisodesError())}>
                  <HorizontalShelf
                    title={t("detail.episodesCount", { count: episodeSelection().seasonEpisodes.length })}
                    cardWidth={mediaLayout.poster.episode}
                    action={
                      episodeSelection().seasonNumbers.length > 1 ? (
                        <SeasonSelector
                          seasons={episodeSelection().seasonNumbers}
                          activeSeason={episodeSelection().activeSeason}
                          onSelectSeason={(num) => {
                            batch(() => {
                              selectedSeason.set(num);
                              selectedEpisodeId.set(null);
                              selectedCandidateKey.set(null);
                              selectedAudioIdx.set(null);
                              selectedSubIdx.set(null);
                            });
                          }}
                        />
                      ) : undefined
                    }
                  >
                    <>
                    <If when={detailEpisodesError()}>
                      <View class="flex-row items-center gap-3 px-2">
                        <Text class="text-destructive text-xs">{detailEpisodesError()}</Text>
                        <Button
                          label={t("library.retry")}
                          variant="outline"
                          size="sm"
                          onPress={() => void retryDetailEpisodes()}
                        />
                      </View>
                    </If>
                    <If when={detailEpisodesLoading() && displayEpisodes().length === 0}>
                      <Text class="text-muted-foreground text-xs px-2">
                        {t("library.loading")}
                      </Text>
                    </If>
                    <Each of={episodeSelection().seasonEpisodes} key={(ep) => ep.Id}>
                      {(ep) => {
                        const episodeEntry = () =>
                          episodeDisplayEntries().find((entry) => entry.item === ep()) ??
                          episodeDisplayEntries().find((entry) => entry.item.Id === ep().Id) ??
                          null;
                        const epThumbUrl = () => {
                          const e = ep();
                          const entry = episodeEntry();
                          const source = entry?.source;
                          const srv = source ? resolveServerForSource(source) : activeServer();
                          const serverUrl = srv ? resolveActiveRouteUrl(srv) : "";
                          const serverKind = source?.serverKind ?? resolveServerKind(srv);
                          const epThumbTag = e.ImageTags?.Primary;
                          return serverUrl && epThumbTag
                            ? buildImageUrl(serverUrl, e.Id, "Primary", epThumbTag, 520, serverKind)
                            : null;
                        };
                        const episodeSourceLabel = () => {
                          const entry = episodeEntry();
                          if (!entry) return "";
                          const primary = effectiveSource();
                          return entry.source.sourceId === primary.sourceId &&
                            entry.source.userId === primary.userId
                            ? ""
                            : entry.source.sourceName;
                        };
                        const epProgress = () =>
                          Math.min(100, Math.max(0, Math.round(ep().UserData?.PlayedPercentage ?? 0)));
                        const epPlayed = () => Boolean(ep().UserData?.Played);
                        const epLabel = () => {
                          const idx = ep().IndexNumber;
                          return idx ? `E${String(idx).padStart(2, "0")}` : "";
                        };
                        const isSelected = () => episodeSelection().activeEpisode?.Id === ep().Id;

                        return (
                          <View
                            onPress={() => {
                              batch(() => {
                                selectedEpisodeId.set(ep().Id);
                                selectedCandidateKey.set(null);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              });
                            }}
                            style={{ width: mediaLayout.poster.episode, gap: 8 }}
                          >
                            <View
                              class={
                                isSelected()
                                  ? "rounded-md bg-card overflow-hidden border-2 border-primary"
                                  : "rounded-md bg-card overflow-hidden"
                              }
                              style={{ width: mediaLayout.poster.episode, height: uiLayout.detail.episodeHeight, position: "relative" }}
                            >
                              {epThumbUrl() ? (
                                <Image
                                  src={epThumbUrl()!}
                                  class="object-cover"
                                  style={{ width: mediaLayout.poster.episode, height: uiLayout.detail.episodeHeight }}
                                />
                              ) : (
                                <View
                                  style={{
                                    flex: 1,
                                    alignItems: "center",
                                    justifyContent: "center",
                                  }}
                                >
                                  <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.episodeTitleSize }}>
                                    {epLabel() || ep().Name}
                                  </Text>
                                </View>
                              )}

                              {isSelected() ? (
                                <View class="absolute top-2 left-2 rounded-xs bg-primary px-2 py-0.5">
                                  <Text class="text-primary-foreground text-xs font-semibold">
                                    {epLabel() || t("detail.selectedVersion")}
                                  </Text>
                                </View>
                              ) : null}

                              {epProgress() > 0 && epProgress() < 95 ? (
                                <View
                                  style={{
                                    position: "absolute",
                                    left: uiLayout.detail.episodeProgressInset,
                                    right: uiLayout.detail.episodeProgressInset,
                                    bottom: uiLayout.detail.episodeProgressInset,
                                    height: uiLayout.detail.episodeProgressHeight,
                                    backgroundColor: uiLayout.detail.episodeProgressTrack,
                                    borderRadius: uiLayout.detail.episodeProgressRadius,
                                  }}
                                >
                                  <View
                                    style={{
                                      width: `${epProgress()}%`,
                                      height: uiLayout.detail.episodeProgressHeight,
                                      backgroundColor: uiLayout.detail.episodeProgressFill,
                                      borderRadius: uiLayout.detail.episodeProgressRadius,
                                    }}
                                  />
                                </View>
                              ) : null}
                            </View>

                            <View class="gap-1">
                              <View class="flex-row items-center justify-between gap-2">
                                <Text
                                  class="text-foreground font-medium line-clamp-1 flex-1"
                                  style={{ fontSize: uiLayout.detail.episodeTitleSize }}
                                >
                                  {epLabel() ? `${epLabel()} · ` : ""}
                                  {ep().Name}
                                </Text>
                                <Text class="text-muted-foreground text-xs tabular-nums">
                                  {[
                                    episodeSourceLabel(),
                                    epPlayed() ? t("detail.played") : "",
                                    formatRuntimeTicks(ep().RunTimeTicks),
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </Text>
                              </View>
                              {ep().Overview ? (
                                <Text class="text-muted-foreground text-xs line-clamp-2">
                                  {ep().Overview}
                                </Text>
                              ) : null}
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                    </>
                  </HorizontalShelf>
                </If>

                {/* Actors & Voice Cast with real Emby portraits */}
                <If when={credits().actors.length > 0}>
                  <HorizontalShelf title={t("detail.cast")} cardWidth={mediaLayout.poster.person}>
                    <Each of={credits().actors} key={(person, i) => person.Id ?? `${person.Name}:${i}`}>
                      {(person) => {
                        const portraitUrl = () => {
                          const p = person();
                          const { serverUrl, serverKind } = serverCtx();
                          return serverUrl && p.Id && p.PrimaryImageTag
                            ? buildImageUrl(
                                serverUrl,
                                p.Id,
                                "Primary",
                                p.PrimaryImageTag,
                                320,
                                serverKind,
                              )
                            : null;
                        };
                        return (
                          <View style={{ width: mediaLayout.poster.person, gap: uiLayout.detail.castGap }}>
                            <View
                              class="rounded-md bg-card overflow-hidden"
                              style={{ width: mediaLayout.poster.person, height: uiLayout.detail.castHeight }}
                            >
                              {portraitUrl() ? (
                                <Image
                                  src={portraitUrl()!}
                                  class="object-cover"
                                  style={{ width: mediaLayout.poster.person, height: uiLayout.detail.castHeight }}
                                />
                              ) : (
                                <View
                                  style={{
                                    flex: 1,
                                    alignItems: "center",
                                    justifyContent: "center",
                                    padding: uiLayout.detail.castFallbackPadding,
                                  }}
                                >
                                  <Text
                                    class="text-muted-foreground font-semibold"
                                    style={{ fontSize: uiLayout.detail.castFallbackSize }}
                                  >
                                    {person().Name.slice(0, 1)}
                                  </Text>
                                </View>
                              )}
                            </View>
                            <View style={{ gap: uiLayout.detail.castMetaGap }}>
                              <Text
                                class="text-foreground font-medium line-clamp-1"
                                style={{ fontSize: uiLayout.detail.castNameSize }}
                              >
                                {person().Name}
                              </Text>
                              {person().Role ? (
                                <Text
                                  class="text-muted-foreground line-clamp-1"
                                  style={{ fontSize: uiLayout.detail.castRoleSize }}
                                >
                                  {person().Role}
                                </Text>
                              ) : null}
                            </View>
                          </View>
                        );
                      }}
                    </Each>
                  </HorizontalShelf>
                </If>

                {/* Similar / Recommended shelf */}
                <If when={similarCards().length > 0 || detailSimilarLoading() || Boolean(detailSimilarError())}>
                  <HorizontalShelf title={t("detail.similar")}>
                    <>
                    <If when={Boolean(detailSimilarError())}>
                      <View class="flex-row items-center gap-3 px-2">
                        <Text class="text-destructive text-xs">{detailSimilarError()}</Text>
                        <Button
                          label={t("library.retry")}
                          variant="outline"
                          size="sm"
                          onPress={() => void retryDetailSimilar()}
                        />
                      </View>
                    </If>
                    <If when={detailSimilarLoading() && similarCards().length === 0}>
                      <Text class="text-muted-foreground text-xs px-2">
                        {t("library.loading")}
                      </Text>
                    </If>
                    <Each of={similarCards()} key={(sim) => sim.id}>
                      {(sim) => (
                        <PosterTile
                          item={sim}
                          onOpen={props.onOpenDetail}
                        />
                      )}
                    </Each>
                    </>
                  </HorizontalShelf>
                </If>
              </View>

              {/* Clean borderless right info column */}
              <View
                class="border-l border-border pl-8 gap-6"
                style={{ width: 300 }}
              >
                {mediaStreams().activeSource ? (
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
                          mediaStreams().activeSource?.Container?.toUpperCase(),
                          formatFileSizeBytes(mediaStreams().activeSource?.Size),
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
                        {mediaStreams().videoStream?.DisplayTitle ??
                          [
                            mediaStreams().videoStream?.Codec?.toUpperCase(),
                            mediaStreams().videoStream?.Width && mediaStreams().videoStream?.Height
                              ? `${mediaStreams().videoStream!.Width}×${mediaStreams().videoStream!.Height}`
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
                        {mediaStreams().videoStream?.VideoRange ?? "SDR"}
                      </Text>
                    </View>
                    <View class="flex-row justify-between gap-3">
                      <Text class="text-muted-foreground text-xs">
                        {t("detail.bitrate")}
                      </Text>
                      <Text class="text-foreground text-xs text-right tabular-nums">
                        {formatBitrateMbps(mediaStreams().activeSource?.Bitrate) || "—"}
                      </Text>
                    </View>
                    <View class="flex-row justify-between gap-3">
                      <Text class="text-muted-foreground text-xs">
                        {t("detail.audio")}
                      </Text>
                      <Text class="text-foreground text-xs text-right line-clamp-1">
                        {mediaStreams().primaryAudio?.DisplayTitle ??
                          [
                            mediaStreams().primaryAudio?.Codec?.toUpperCase(),
                            mediaStreams().primaryAudio?.ChannelLayout ??
                              (mediaStreams().primaryAudio?.Channels ? `${mediaStreams().primaryAudio!.Channels}ch` : ""),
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
                        {mediaStreams().subStreams.length > 0
                          ? t("detail.trackCount", { count: mediaStreams().subStreams.length })
                          : t("detail.none")}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {mediaStreams().activeSource ? <Separator /> : null}

                <View class="gap-3">
                  <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                    {t("detail.productionInfo")}
                  </Text>
                  {credits().directors ? (
                    <View style={{ gap: uiLayout.detail.infoRowGap }}>
                      <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.infoLabelSize }}>
                        {t("detail.director")}
                      </Text>
                      <Text class="text-foreground" style={{ fontSize: uiLayout.detail.infoValueSize }}>
                        {credits().directors}
                      </Text>
                    </View>
                  ) : null}
                  {credits().studios.length > 0 ? (
                    <View style={{ gap: uiLayout.detail.infoRowGap }}>
                      <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.infoLabelSize }}>
                        {t("detail.studio")}
                      </Text>
                      <Text class="text-foreground" style={{ fontSize: uiLayout.detail.infoValueSize }}>
                        {credits().studios.join(" · ")}
                      </Text>
                    </View>
                  ) : null}
                  {detailItem()?.Genres && detailItem()!.Genres!.length > 0 ? (
                    <View style={{ gap: uiLayout.detail.infoRowGap }}>
                      <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.infoLabelSize }}>
                        {t("detail.genres")}
                      </Text>
                      <Text class="text-foreground" style={{ fontSize: uiLayout.detail.infoValueSize }}>
                        {detailItem()!.Genres!.join(" · ")}
                      </Text>
                    </View>
                  ) : null}
                  {credits().externalLinks.length > 0 ? (
                    <View style={{ gap: uiLayout.detail.infoRowGap }}>
                      <Text class="text-muted-foreground" style={{ fontSize: uiLayout.detail.infoLabelSize }}>
                        {t("detail.externalLinks")}
                      </Text>
                      <Text class="text-foreground" style={{ fontSize: uiLayout.detail.infoValueSize }}>
                        {credits().externalLinks.map((l) => l.Name).join(" · ")}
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

                  <Each of={TRACKER_ORDER}>
                    {(idAccessor) => {
                      const id = idAccessor();
                      const adapter = getTrackerAdapter(id);
                      const connected = () => trackerAuthStatus()[id];
                      const entry = () => detailTrackerEntries()[id];
                      const bKey = () => {
                        const item = detailItem();
                        return item ? trackerBindingKey(item) : "";
                      };
                      const ready = () => {
                        const item = detailItem();
                        const ctx = detailTrackerContext();
                        return Boolean(item && ctx?.itemId === item.Id && ctx.key === bKey());
                      };
                      const boundId = () => {
                        const item = detailItem();
                        return item ? resolveItemTrackerRemoteId(item, id, detailTrackerSource()) : null;
                      };
                      const openEditor = () => {
                        const item = detailItem();
                        const source = detailTrackerSource();
                        if (item && source) edit.set(beginTrackerEdit(item, id, source));
                      };
                      const openBinding = () => {
                        const item = detailItem();
                        if (!item || !detailTrackerSource()) return;
                        batch(() => {
                          binding.set({ id, context: detailTrackerContext() });
                          bindSearching.set(false);
                          bindSearchQuery.set(item.OriginalTitle || item.Name);
                          bindSearchResults.set([]);
                        });
                      };

                      const summaryText = () => {
                        const e = entry();
                        if (e) {
                          return [
                            t(`tracker.${e.status}`),
                            e.totalEpisodes
                              ? t("tracker.progress", { count: e.progress, total: e.totalEpisodes })
                              : e.progress > 0
                                ? t("tracker.episode", { count: e.progress })
                                : "",
                            e.score > 0 ? `★ ${e.score}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ");
                        }
                        const bid = boundId();
                        if (bid) return `#${bid}`;
                        return connected() ? t("tracker.unmatched") : t("tracker.unauthorized");
                      };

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
                              {summaryText()}
                            </Text>
                          </View>

                          {connected() ? (
                            <View style={{ flexDirection: "row", gap: 6 }}>
                              <MotionPopover
                                open={edit()?.trackerId === id && edit()?.context === detailTrackerContext()}
                                onOpenChange={(e) => (e.open ? openEditor() : edit.set(null))}
                                placement="left"
                                align="start"
                                offset={8}
                                trigger={
                                  <Button
                                    label={detailTrackerSaving()[id] ? t("detail.saving") : t("detail.statusAndScore")}
                                    onPress={openEditor}
                                    disabled={!ready() || !boundId() || detailTrackerLoading() || detailTrackerSaving()[id]}
                                    size="sm"
                                    variant="ghost"
                                  />
                                }
                              >
                                <PopoverContent style={{ width: 248, padding: 12, gap: 10 }}>
                                  <Text class="text-foreground font-semibold" style={{ fontSize: 12.5 }}>
                                    {detailItem()?.Name ?? ""} · {adapter.displayName} #{boundId()}
                                  </Text>
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                                    {TRACKER_STATUSES.map((status) => (
                                      <Button
                                        label={t(`tracker.${status}`)}
                                        size="sm"
                                        variant={entry()?.status === status ? "default" : "outline"}
                                        onPress={() => {
                                          const currentEditor = edit();
                                          edit.set(null);
                                          void currentEditor?.submit({ status });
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
                                          entry() && Math.round(entry()!.score) === score
                                            ? "default"
                                            : "ghost"
                                        }
                                        onPress={() => {
                                          const currentEditor = edit();
                                          edit.set(null);
                                          void currentEditor?.submit({ score });
                                        }}
                                      />
                                    ))}
                                  </View>
                                </PopoverContent>
                              </MotionPopover>

                              <MotionPopover
                                open={binding()?.id === id && binding()?.context === detailTrackerContext()}
                                onOpenChange={(e) => (e.open ? openBinding() : binding.set(null))}
                                placement="left"
                                align="start"
                                offset={8}
                                trigger={
                                  <Button
                                    label={boundId() ? t("detail.rebind") : t("detail.bind")}
                                    onPress={openBinding}
                                    disabled={!ready()}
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
                                          batch(() => {
                                            bindSearchQuery.set(e.value);
                                            bindSearchResults.set([]);
                                            bindSearching.set(false);
                                          });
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
                                      <Each of={bindSearchResults().slice(0, 5)} key={(c) => c.remoteId}>
                                        {(cand) => (
                                          <Button
                                            label={[
                                              cand().title,
                                              cand().year ? `(${cand().year})` : "",
                                              cand().totalEpisodes
                                                ? t("detail.episodeShort", { count: cand().totalEpisodes! })
                                                : "",
                                            ]
                                              .filter(Boolean)
                                              .join(" ")}
                                            size="sm"
                                            variant="ghost"
                                            onPress={() => {
                                              const item = detailItem();
                                              const target = binding();
                                              const c = cand();
                                              if (
                                                !item ||
                                                !target ||
                                                target.id !== id ||
                                                target.context !== detailTrackerContext() ||
                                                !bindSearchResults().includes(c)
                                              ) {
                                                return;
                                              }
                                              binding.set(null);
                                              const source = detailTrackerSource();
                                              if (
                                                !source ||
                                                !bindTrackerRemoteId(bKey(), id, c.remoteId, source)
                                              ) {
                                                return;
                                              }
                                              toast(t("detail.boundToast", { tracker: adapter.displayName, title: c.title }));
                                              void loadDetailTrackerStatuses(item, undefined, source);
                                            }}
                                          />
                                        )}
                                      </Each>
                                    </View>
                                  ) : null}
                                </PopoverContent>
                              </MotionPopover>
                            </View>
                          ) : null}
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </View>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
