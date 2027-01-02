import {
  computed,
  effect,
  Image,
  linkedSignal,
  Scroll,
  signal,
  Text,
  View,
  type ScrollRef,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import { Tab, Tabs } from "nsh/base";
import { Button, Slider, Spinner } from "nsh-shadcn";
import { uiLayout } from "../../theme/layout";
import { animateLocalLayout, lyricLineTransition, musicSheetMotion, musicViewTransition, reducedMotion, transition } from "../../theme/motion";
import type { MusicLyricsResult, MusicLyricLine } from "../../lib/mediabrowser/music";
import type { AudioEngineState, MusicQueueItem, RepeatMode } from "./types";
import { musicIcons } from "./MusicMiniDock";
import { MusicMeshBackdrop } from "./MusicMeshBackdrop";

type OverlayTab = "lyrics" | "queue";

const OVERLAY_TAB_INDICATOR = "inset-y-1 rounded-lg bg-secondary";

function formatOverlayTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function activeLyricIndex(lines: MusicLyricLine[], positionSeconds: number): number {
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i].startSeconds;
    if (typeof start === "number" && start <= positionSeconds) active = i;
  }
  return active;
}

function queueEntrySubtitle(entry: MusicQueueItem): string {
  const artists = entry.artists?.filter(Boolean).join(", ") ?? "";
  return [artists, entry.albumName ?? ""].filter(Boolean).join(" · ");
}

export interface NowPlayingOverlayProps {
  open?: boolean;
  track: MusicQueueItem | null;
  coverUrl: string | null;
  status: AudioEngineState["status"];
  positionSeconds: number;
  durationSeconds: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  qualityLabel?: string | null;
  qualityPills?: string[];
  isFavorite?: boolean;
  lyrics: MusicLyricsResult | null;
  lyricsLoading?: boolean;
  queueEntries: MusicQueueItem[];
  activeQueueEntryId?: string | null;
  sourceLabel?: string | null;
  playlistReadOnly?: boolean;
  onCollapse: () => void;
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (seconds: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleFavorite?: (favorite: boolean) => void;
  onAddToPlaylist?: () => void;
  onJumpToEntry?: (entry: MusicQueueItem) => void;
  onRemoveEntry?: (entry: MusicQueueItem) => void;
}

export function NowPlayingOverlay(props: NowPlayingOverlayProps) {
  const activeTab = signal<OverlayTab>("lyrics");
  const isOpen = () => props.open ?? true;
  const sheet = musicSheetMotion(isOpen);
  const tabContentMotion = musicViewTransition(activeTab);
  const scrubPreview = linkedSignal<number | null>(() => {
    props.track?.queueEntryId;
    return null;
  });

  const duration = () =>
    Math.max(0, props.durationSeconds > 0 ? props.durationSeconds : (props.track?.durationSeconds ?? 0));

  const displayPosition = () => {
    const dur = duration();
    const preview = scrubPreview();
    if (preview !== null) return dur > 0 ? Math.min(dur, Math.max(0, preview)) : 0;
    const pos = Math.max(0, props.positionSeconds);
    return dur > 0 ? Math.min(dur, pos) : pos;
  };

  const remainingLabel = () => {
    const dur = duration();
    if (dur <= 0) return formatOverlayTime(0);
    return `-${formatOverlayTime(Math.max(0, dur - displayPosition()))}`;
  };

  const activeEntryId = () => props.activeQueueEntryId ?? props.track?.queueEntryId ?? null;

  const queuePosition = () => {
    const id = activeEntryId();
    if (!id || props.queueEntries.length === 0) return -1;
    return props.queueEntries.findIndex((entry) => entry.queueEntryId === id);
  };

  const caption = () => {
    const track = props.track;
    const source =
      props.sourceLabel?.trim() ||
      track?.albumName?.trim() ||
      track?.artists?.filter(Boolean).join(", ") ||
      "";
    const index = queuePosition();
    const parts: string[] = [];
    if (source) parts.push(source);
    if (index >= 0) {
      parts.push(t("music.queuePosition", { index: index + 1, total: props.queueEntries.length }));
    }
    return parts.join(" · ");
  };

  const trackSubtitle = () => {
    const track = props.track;
    if (!track) return "";
    const artists = track.artists?.filter(Boolean).join(", ") ?? "";
    return [artists, track.albumName ?? ""].filter(Boolean).join(" · ");
  };

  const pills = () => {
    const extra = props.qualityPills?.map((value) => value.trim()).filter(Boolean) ?? [];
    const single = (props.qualityLabel ?? props.track?.qualityLabel ?? "").trim();
    if (single && !extra.includes(single)) return [...extra, single];
    return extra;
  };

  const isPlaying = () => props.status === "playing";
  const hasTrack = () => Boolean(props.track);

  const playLabel = () => {
    if (props.status === "loading") return t("music.loading");
    return isPlaying() ? t("music.pause") : t("music.play");
  };

  const playIcon = () => {
    if (props.status === "loading") return "loader";
    return isPlaying() ? musicIcons.pause : musicIcons.play;
  };

  const repeatIcon = () => (props.repeatMode === "one" ? musicIcons.repeatOne : musicIcons.repeat);
  const repeatLabel = () => {
    if (props.repeatMode === "one") return t("music.repeatOne");
    if (props.repeatMode === "all") return t("music.repeatAll");
    return t("music.repeatOff");
  };

  const lyricLines = () => props.lyrics?.lines ?? [];
  const isSynced = () => Boolean(props.lyrics?.synced);
  const activeLyric = computed(() => activeLyricIndex(lyricLines(), props.positionSeconds));
  const showRightPane = computed(
    () => activeTab() === "queue" || Boolean(props.lyricsLoading) || lyricLines().length > 0,
  );

  let splitContainerRef: ViewRef | null = null;
  let lastSplitVisible: boolean | null = null;
  effect(() => {
    const visible = showRightPane();
    if (lastSplitVisible !== null && lastSplitVisible !== visible) {
      animateLocalLayout(splitContainerRef);
    }
    lastSplitVisible = visible;
  });

  let lyricsScrollRef: ScrollRef | null = null;
  const lyricOffsets: number[] = [];
  const lyricsViewport = signal(0);
  const lyricMeasureTick = signal(0);
  let lastScrolledIndex = -1;
  let lastMeasureTick = -1;
  let lastLyricsKey = "";

  effect(() => {
    const key = props.track?.queueEntryId ?? "";
    const index = activeLyric();
    const measure = lyricMeasureTick();
    const tab = activeTab();
    const synced = isSynced();
    const lineCount = lyricLines().length;
    if (key !== lastLyricsKey) {
      lastLyricsKey = key;
      lastScrolledIndex = -1;
      lastMeasureTick = -1;
      lyricOffsets.length = 0;
      lyricsScrollRef?.scrollTo({ y: 0, animated: false });
    }
    if (tab !== "lyrics" || !synced || lineCount === 0) {
      lastScrolledIndex = -1;
      return;
    }
    if (index < 0) {
      lastScrolledIndex = index;
      return;
    }
    if (index === lastScrolledIndex && measure === lastMeasureTick) return;
    const offset = lyricOffsets[index];
    if (typeof offset !== "number") return;
    lastScrolledIndex = index;
    lastMeasureTick = measure;
    const viewport = lyricsViewport();
    const anchor = Math.max(
      0,
      Math.round(viewport * uiLayout.music.nowPlaying.lyricAnchorRatio),
    );
    const target = Math.max(0, offset - anchor);
    lyricsScrollRef?.scrollTo({ y: target, animated: !reducedMotion() });
  });

  const tabClass = (selected: boolean) =>
    `h-8 px-3.5 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:ring-ring active:opacity-70 ${
      selected ? (reducedMotion() ? "bg-secondary" : "") : "hover:bg-accent/40"
    }`;

  const tabTextClass = (selected: boolean) =>
    selected
      ? "text-sm font-semibold text-secondary-foreground"
      : "text-sm font-normal text-foreground/80";

  return (
    <>
      {sheet.mounted() ? (
    <View class="absolute inset-0" style={sheet.style()}>
      {/* Cover-sampled GPU gradient mesh backdrop */}
      <View class="absolute inset-0 overflow-hidden" style={{ pointerEvents: "none" }}>
        <MusicMeshBackdrop coverUrl={props.coverUrl} />
        <View class="absolute inset-0 bg-background/15" />
      </View>

      <View
        class="flex-1 min-h-0 w-full gap-4 px-10 py-6"
        style={{
          minHeight: 0,
          width: "100%",
        }}
      >
        {/* Full-width top bar anchored to window edges */}
        <View class="w-full flex-row items-center justify-between gap-3">
          <Button
            class="rounded-full"
            style={transition("colors, opacity, transform")}
            icon="chevron-down"
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("music.collapse")}
            onPress={props.onCollapse}
          />
          <Text class="flex-1 min-w-0 text-right text-xs text-foreground/60 line-clamp-1">
            {caption() || t("music.nowPlaying")}
          </Text>
        </View>

        {/* Full-width 50/50 split when lyrics/queue are visible; centered album art when no lyrics */}
        <View
          ref={(r) => {
            splitContainerRef = r;
          }}
          class="flex-1 min-h-0 w-full flex-row items-stretch"
          style={{ minHeight: 0, gap: showRightPane() ? uiLayout.music.nowPlaying.columnGap : 0 }}
        >
          {/* Left half: centered album art, metadata, progress, transport */}
          <View class="flex-1 min-w-0 items-center justify-center">
            <View
              class="justify-center gap-5"
              style={{ width: uiLayout.music.nowPlaying.leftWidth }}
            >
            <View
              class="items-center justify-center overflow-hidden rounded-xl border border-border/40 bg-card shadow-2xl"
              style={{
                width: uiLayout.music.nowPlaying.coverSize,
                height: uiLayout.music.nowPlaying.coverSize,
              }}
            >
              {props.coverUrl ? (
                <Image src={props.coverUrl} class="w-full h-full object-cover" />
              ) : (
                <View class="flex-1 items-center justify-center bg-secondary">
                  <Text class="text-6xl text-muted-foreground">♪</Text>
                </View>
              )}
            </View>

            <View class="w-full gap-1.5">
              <View class="w-full flex-row items-start justify-between gap-3">
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-xl font-bold text-foreground line-clamp-2">
                    {props.track?.name ?? t("music.nothingPlaying")}
                  </Text>
                  {trackSubtitle() ? (
                    <Text class="text-sm text-foreground/70 line-clamp-1">{trackSubtitle()}</Text>
                  ) : null}
                </View>
                <View class="shrink-0 flex-row items-center gap-1">
                  {props.onToggleFavorite ? (
                    <Button
                      class="rounded-full"
                      style={transition("colors, opacity, transform")}
                      icon="heart"
                      variant={props.isFavorite ? "secondary" : "ghost"}
                      size="icon-sm"
                      accessibilityLabel={
                        props.isFavorite ? t("music.unfavorite") : t("music.favorite")
                      }
                      accessibilityState={{ checked: Boolean(props.isFavorite) }}
                      disabled={!hasTrack()}
                      onPress={() => props.onToggleFavorite?.(!props.isFavorite)}
                    />
                  ) : null}
                  {!props.playlistReadOnly && props.onAddToPlaylist ? (
                    <Button
                      class="rounded-full"
                      style={transition("colors, opacity, transform")}
                      icon="plus"
                      variant="ghost"
                      size="icon-sm"
                      accessibilityLabel={t("music.addToPlaylist")}
                      disabled={!hasTrack()}
                      onPress={props.onAddToPlaylist}
                    />
                  ) : null}
                </View>
              </View>
            </View>

            {/* Scrubber */}
            <View class="w-full flex-row items-center gap-2">
              <Text
                class="tabular-nums font-mono text-xs text-foreground/65"
                style={{ minWidth: uiLayout.music.nowPlaying.timeMinWidth }}
              >
                {formatOverlayTime(displayPosition())}
              </Text>
              <View class="flex-1 min-w-0">
                <Slider
                  value={[
                    duration() > 0 ? Math.min(duration(), Math.max(0, displayPosition())) : 0,
                  ]}
                  min={0}
                  max={duration() > 0 ? duration() : 1}
                  step={1}
                  disabled={!hasTrack() || duration() <= 0}
                  accessibilityLabel={t("music.progress")}
                  onValueChange={(e) => {
                    const value = e.value[0];
                    if (typeof value === "number" && duration() > 0) scrubPreview.set(value);
                  }}
                  onValueCommit={(e) => {
                    const value = e.value[0];
                    if (typeof value === "number" && duration() > 0) props.onSeek(value);
                    scrubPreview.set(null);
                  }}
                />
              </View>
              <Text
                class="tabular-nums font-mono text-xs text-foreground/65"
                style={{ minWidth: uiLayout.music.nowPlaying.timeMinWidth, textAlign: "right" }}
              >
                {remainingLabel()}
              </Text>
            </View>

            {/* Transport */}
            <View class="w-full flex-row items-center justify-center gap-4">
              <Button
                class="rounded-full"
                style={transition("colors, opacity, transform")}
                icon={musicIcons.shuffle}
                variant={props.shuffle ? "secondary" : "ghost"}
                size="icon"
                accessibilityLabel={t("music.shuffle")}
                accessibilityState={{ pressed: props.shuffle }}
                disabled={!hasTrack()}
                onPress={props.onToggleShuffle}
              />
              <Button
                class="rounded-full"
                style={transition("colors, opacity, transform")}
                icon={musicIcons.previous}
                variant="ghost"
                size="icon"
                accessibilityLabel={t("music.previous")}
                disabled={!hasTrack()}
                onPress={props.onPrevious}
              />
              <Button
                class="rounded-full"
                style={{
                  ...transition("colors, opacity, transform"),
                  width: uiLayout.music.nowPlaying.playButtonSize,
                  height: uiLayout.music.nowPlaying.playButtonSize,
                  borderRadius: uiLayout.music.nowPlaying.playButtonRadius,
                }}
                icon={playIcon()}
                variant="default"
                size="icon"
                accessibilityLabel={playLabel()}
                disabled={!hasTrack()}
                onPress={props.onTogglePlay}
              />
              <Button
                class="rounded-full"
                style={transition("colors, opacity, transform")}
                icon={musicIcons.next}
                variant="ghost"
                size="icon"
                accessibilityLabel={t("music.next")}
                disabled={!hasTrack()}
                onPress={props.onNext}
              />
              <Button
                class="rounded-full"
                style={transition("colors, opacity, transform")}
                icon={repeatIcon()}
                variant={props.repeatMode !== "off" ? "secondary" : "ghost"}
                size="icon"
                accessibilityLabel={repeatLabel()}
                disabled={!hasTrack()}
                onPress={props.onCycleRepeat}
              />
            </View>

            {pills().length > 0 ? (
              <Text class="w-full text-center font-mono text-xs tracking-wide text-foreground/45 line-clamp-1">
                {pills().join(" · ")}
              </Text>
            ) : null}
            </View>
          </View>

          {/* Right half: unobstructed Apple Music-style lyrics or queue (hidden when no lyrics so cover centers) */}
          {showRightPane() ? (
          <View
            class="flex-1 min-w-0 min-h-0 flex-col"
            style={{
              minHeight: 0,
              paddingHorizontal: uiLayout.music.nowPlaying.rightPaddingX,
            }}
          >
            <View class="flex-1 min-h-0 w-full" style={{ minHeight: 0, ...tabContentMotion }}>
              {activeTab() === "lyrics" ? (
                <View class="flex-1 min-h-0 w-full" style={{ minHeight: 0 }}>
                  {props.lyricsLoading ? (
                    <View class="flex-1 items-center justify-center gap-2">
                      <Spinner />
                      <Text class="text-xs text-foreground/60">{t("music.lyricsLoading")}</Text>
                    </View>
                  ) : lyricLines().length === 0 ? (
                    <View class="flex-1 items-center justify-center gap-2 px-6">
                      <Text class="text-base font-medium text-foreground">
                        {t("music.lyricsEmptyTitle")}
                      </Text>
                      <Text class="text-xs text-foreground/60 text-center">
                        {t("music.lyricsEmptyHint")}
                      </Text>
                      <Button
                        class="rounded-full"
                        style={transition("colors, opacity, transform")}
                        label={t("music.showQueue")}
                        icon="gallery-vertical-end"
                        variant="outline"
                        size="sm"
                        onPress={() => activeTab.set("queue")}
                      />
                    </View>
                  ) : isSynced() ? (
                    <Scroll
                      class="flex-1"
                      smoothWheel
                      scrollbar={false}
                      fadingEdgeLength={uiLayout.music.nowPlaying.lyricFadeEdge}
                      ref={(r) => {
                        lyricsScrollRef = r;
                      }}
                      onLayout={(e) => lyricsViewport.set(e.bounds.size.height)}
                    >
                      <View class="w-full gap-6 py-24">
                        {lyricLines().map((line, index) => {
                          const startSeconds = line.startSeconds;
                          const seekable = typeof startSeconds === "number";
                          const lineClass = () => {
                            const active = activeLyric();
                            if (active === index) {
                              return "text-3xl font-bold leading-snug text-foreground text-left";
                            }
                            if (active >= 0 && Math.abs(active - index) === 1) {
                              return "text-3xl font-bold leading-snug text-foreground/45 hover:text-foreground/75 text-left";
                            }
                            return "text-3xl font-bold leading-snug text-foreground/25 hover:text-foreground/65 text-left";
                          };
                          return (
                            <View
                              class="w-full items-start rounded-xl px-2 py-1 hover:bg-secondary/20"
                              style={lyricLineTransition()}
                              role={seekable ? "button" : undefined}
                              focusable={seekable}
                              onPress={
                                typeof startSeconds === "number"
                                  ? () => props.onSeek(startSeconds)
                                  : undefined
                              }
                              onLayout={(e) => {
                                lyricOffsets[index] = e.bounds.origin.y;
                                if (activeLyric() === index) {
                                  lyricMeasureTick.set(lyricMeasureTick() + 1);
                                }
                              }}
                            >
                              <Text
                                class={lineClass()}
                                style={lyricLineTransition()}
                              >
                                {line.text}
                              </Text>
                            </View>
                          );
                        })}
                      </View>
                    </Scroll>
                  ) : (
                    <Scroll
                      class="flex-1"
                      smoothWheel
                      scrollbar={false}
                      fadingEdgeLength={uiLayout.music.nowPlaying.lyricFadeEdge}
                    >
                      <View class="w-full gap-5 py-16">
                        {lyricLines().map((line) => (
                          <Text class="text-2xl font-medium leading-snug text-foreground/80 text-left">
                            {line.text}
                          </Text>
                        ))}
                      </View>
                    </Scroll>
                  )}
                </View>
              ) : (
                <View class="flex-1 min-h-0 w-full" style={{ minHeight: 0 }}>
                  {props.queueEntries.length === 0 ? (
                    <View class="flex-1 items-center justify-center px-6">
                      <Text class="text-sm text-foreground/60">{t("music.queueEmpty")}</Text>
                    </View>
                  ) : (
                    <Scroll
                      class="flex-1"
                      smoothWheel
                      scrollbar={false}
                      fadingEdgeLength={uiLayout.music.nowPlaying.lyricFadeEdge}
                    >
                      <View class="gap-1 py-1 pr-1">
                        {props.queueEntries.map((entry, index) => {
                          const isCurrent = entry.queueEntryId === activeEntryId();
                          return (
                            <View
                              class={
                                isCurrent
                                  ? "flex-row items-center gap-2 rounded-lg border border-primary/50 bg-secondary px-3 py-2.5"
                                  : "flex-row items-center gap-2 rounded-lg border border-transparent px-3 py-2.5 hover:bg-secondary/50"
                              }
                              style={transition("colors, opacity, transform")}
                            >
                              <View
                                class="flex-1 min-w-0 flex-row items-center gap-3"
                                role="button"
                                focusable
                                accessibilityLabel={t("music.playTrack", { title: entry.name })}
                                onPress={
                                  props.onJumpToEntry
                                    ? () => props.onJumpToEntry?.(entry)
                                    : undefined
                                }
                              >
                                <Text class="tabular-nums text-xs text-muted-foreground shrink-0">
                                  {String(index + 1).padStart(2, "0")}
                                </Text>
                                <View class="flex-1 min-w-0 gap-0.5">
                                  <Text
                                    class={
                                      isCurrent
                                        ? "text-sm font-semibold text-primary line-clamp-1"
                                        : "text-sm font-medium text-foreground line-clamp-1"
                                    }
                                  >
                                    {entry.name}
                                  </Text>
                                  {queueEntrySubtitle(entry) ? (
                                    <Text class="text-xs text-muted-foreground line-clamp-1">
                                      {queueEntrySubtitle(entry)}
                                    </Text>
                                  ) : null}
                                </View>
                                <Text class="tabular-nums text-xs text-muted-foreground shrink-0">
                                  {formatOverlayTime(entry.durationSeconds)}
                                </Text>
                              </View>
                              {props.onRemoveEntry ? (
                                <Button
                                  style={transition("colors, opacity, transform")}
                                  icon="x"
                                  variant="ghost"
                                  size="icon-xs"
                                  accessibilityLabel={t("music.removeFromQueue")}
                                  onPress={() => props.onRemoveEntry?.(entry)}
                                />
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    </Scroll>
                  )}
                </View>
              )}
            </View>
          </View>
          ) : null}
        </View>

        {/* Bottom-right Lyrics / Queue switcher (out of the lyrics' way, Apple Music style) */}
        <View class="w-full flex-row items-center justify-end">
          <Tabs
            orientation="horizontal"
            class="flex-row items-center gap-1 rounded-xl border border-border/70 bg-card/70 p-1"
            indicatorClass={reducedMotion() ? null : OVERLAY_TAB_INDICATOR}
          >
            {(["lyrics", "queue"] as const).map((tab) => {
              const selected = () => activeTab() === tab;
              const label = () =>
                tab === "lyrics"
                  ? t("music.tabLyrics")
                  : t("music.tabQueue", { count: props.queueEntries.length });
              return (
                <Tab
                  selected={selected()}
                  class={tabClass(selected())}
                  style={transition("opacity")}
                  onPress={() => activeTab.set(tab)}
                >
                  <Text class={tabTextClass(selected())}>{label()}</Text>
                </Tab>
              );
            })}
          </Tabs>
        </View>
      </View>
    </View>
      ) : null}
    </>
  );
}
