import { computed, Image, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Slider, Spinner } from "nsh-shadcn";
import { AmbientGlow } from "../../components/AmbientGlow";
import { uiLayout } from "../../theme/layout";
import { transition } from "../../theme/motion";
import type { MusicLyricsResult, MusicLyricLine } from "../../lib/mediabrowser/music";
import type { AudioEngineState, MusicQueueItem, RepeatMode } from "./types";
import { musicIcons } from "./MusicMiniDock";

type OverlayTab = "lyrics" | "queue";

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

  return (
    <View class="absolute inset-0 bg-background/95" style={{ pointerEvents: "auto" }}>
      {/* Ambient backdrop: cover tint + AmbientGlow */}
      <View class="absolute inset-0 overflow-hidden" style={{ pointerEvents: "none" }}>
        <AmbientGlow />
        {props.coverUrl ? (
          <Image src={props.coverUrl} class="absolute inset-0 w-full h-full object-cover opacity-20" />
        ) : null}
        <View class="absolute inset-0 bg-background/90" />
      </View>

      <View class="flex-1 min-h-0 px-10 py-6 gap-5" style={{ minHeight: 0 }}>
        {/* Top bar */}
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 flex-row items-center gap-3">
            <Button
              style={transition()}
              icon="chevron-down"
              variant="ghost"
              size="icon-sm"
              accessibilityLabel={t("music.collapse")}
              onPress={props.onCollapse}
            />
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-foreground line-clamp-1">
                {props.track?.name ?? t("music.nothingPlaying")}
              </Text>
              {caption() ? (
                <Text class="text-xs text-muted-foreground line-clamp-1">{caption()}</Text>
              ) : null}
            </View>
          </View>
          {!props.playlistReadOnly && props.onAddToPlaylist ? (
            <Button
              style={transition()}
              label={t("music.addToPlaylist")}
              icon="plus"
              variant="secondary"
              size="sm"
              disabled={!hasTrack()}
              onPress={props.onAddToPlaylist}
            />
          ) : null}
        </View>

        {/* Two-column split */}
        <View
          class="flex-1 min-h-0 flex-row gap-8"
          style={{
            minHeight: 0,
            maxWidth: uiLayout.music.nowPlaying.maxContentWidth,
            width: "100%",
            alignSelf: "center",
          }}
        >
          {/* Left: cover, metadata, scrubber, transport */}
          <View class="flex-1 min-w-0 items-center justify-center gap-5">
            <View
              class="overflow-hidden border border-border bg-card shadow-xl"
              style={{
                width: uiLayout.music.nowPlaying.coverSize,
                height: uiLayout.music.nowPlaying.coverSize,
                borderRadius: uiLayout.music.nowPlaying.coverRadius,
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

            <View class="w-full items-center gap-1.5">
              <View class="flex-row items-center justify-center gap-2 max-w-full">
                <Text class="text-2xl font-semibold text-foreground text-center line-clamp-2">
                  {props.track?.name ?? t("music.nothingPlaying")}
                </Text>
                {props.onToggleFavorite ? (
                  <Button
                    style={transition()}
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
              </View>
              {trackSubtitle() ? (
                <Text class="text-sm text-muted-foreground text-center line-clamp-1">
                  {trackSubtitle()}
                </Text>
              ) : null}
              {pills().length > 0 ? (
                <View class="flex-row flex-wrap items-center justify-center gap-1.5 pt-1">
                  {pills().map((pill) => (
                    <Badge class="font-mono" label={pill} variant="outline" />
                  ))}
                </View>
              ) : null}
            </View>

            {/* Scrubber */}
            <View class="w-full flex-row items-center gap-2" style={{ maxWidth: uiLayout.music.nowPlaying.progressWidth }}>
              <Text
                class="tabular-nums text-xs text-muted-foreground"
                style={{ minWidth: uiLayout.music.nowPlaying.timeMinWidth, textAlign: "right" }}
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
                class="tabular-nums text-xs text-muted-foreground"
                style={{ minWidth: uiLayout.music.nowPlaying.timeMinWidth }}
              >
                {formatOverlayTime(duration())}
              </Text>
            </View>

            {/* Transport */}
            <View class="flex-row items-center justify-center gap-2">
              <Button
                style={transition()}
                icon={musicIcons.shuffle}
                variant={props.shuffle ? "secondary" : "ghost"}
                size="icon"
                accessibilityLabel={t("music.shuffle")}
                accessibilityState={{ pressed: props.shuffle }}
                disabled={!hasTrack()}
                onPress={props.onToggleShuffle}
              />
              <Button
                style={transition()}
                icon={musicIcons.previous}
                variant="ghost"
                size="icon"
                accessibilityLabel={t("music.previous")}
                disabled={!hasTrack()}
                onPress={props.onPrevious}
              />
              <Button
                style={{
                  ...transition(),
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
                style={transition()}
                icon={musicIcons.next}
                variant="ghost"
                size="icon"
                accessibilityLabel={t("music.next")}
                disabled={!hasTrack()}
                onPress={props.onNext}
              />
              <Button
                style={transition()}
                icon={repeatIcon()}
                variant={props.repeatMode !== "off" ? "secondary" : "ghost"}
                size="icon"
                accessibilityLabel={repeatLabel()}
                disabled={!hasTrack()}
                onPress={props.onCycleRepeat}
              />
            </View>
          </View>

          {/* Right: lyrics / queue */}
          <View class="flex-1 min-w-0 min-h-0 flex-col gap-3" style={{ minHeight: 0 }}>
            <View class="self-start flex-row items-center rounded-full border border-border bg-secondary/40 p-1 gap-1">
              <Button
                style={transition()}
                label={t("music.tabLyrics")}
                variant={activeTab() === "lyrics" ? "secondary" : "ghost"}
                size="sm"
                accessibilityState={{ selected: activeTab() === "lyrics" }}
                onPress={() => activeTab.set("lyrics")}
              />
              <Button
                style={transition()}
                label={t("music.tabQueue", { count: props.queueEntries.length })}
                variant={activeTab() === "queue" ? "secondary" : "ghost"}
                size="sm"
                accessibilityState={{ selected: activeTab() === "queue" }}
                onPress={() => activeTab.set("queue")}
              />
            </View>

            {activeTab() === "lyrics" ? (
              <View class="flex-1 min-h-0" style={{ minHeight: 0 }}>
                {props.lyricsLoading ? (
                  <View class="flex-1 items-center justify-center gap-2">
                    <Spinner />
                    <Text class="text-xs text-muted-foreground">{t("music.lyricsLoading")}</Text>
                  </View>
                ) : lyricLines().length === 0 ? (
                  <View class="flex-1 items-center justify-center gap-2 px-6">
                    <Text class="text-base font-medium text-foreground">
                      {t("music.lyricsEmptyTitle")}
                    </Text>
                    <Text class="text-xs text-muted-foreground text-center">
                      {t("music.lyricsEmptyHint")}
                    </Text>
                    <Button
                      style={transition()}
                      label={t("music.showQueue")}
                      icon="gallery-vertical-end"
                      variant="outline"
                      size="sm"
                      onPress={() => activeTab.set("queue")}
                    />
                  </View>
                ) : isSynced() ? (
                  <Scroll class="flex-1" smoothWheel>
                    <View class="gap-1 py-3 px-2 items-center">
                      {lyricLines().map((line, index) => {
                        const isActive = activeLyric() === index;
                        const startSeconds = line.startSeconds;
                        return (
                          <View
                            class={
                              isActive
                                ? "w-full items-center rounded-xl bg-secondary/60 px-4 py-2"
                                : "w-full items-center rounded-xl px-4 py-1.5 hover:bg-secondary/40"
                            }
                            style={transition()}
                            onPress={
                              typeof startSeconds === "number"
                                ? () => props.onSeek(startSeconds)
                                : undefined
                            }
                          >
                            <Text
                              class={
                                isActive
                                  ? "text-xl font-semibold text-foreground text-center"
                                  : "text-base text-muted-foreground text-center"
                              }
                            >
                              {line.text}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  </Scroll>
                ) : (
                  <Scroll class="flex-1" smoothWheel>
                    <View class="gap-3 py-4 px-4 items-center">
                      {lyricLines().map((line) => (
                        <Text class="text-base text-foreground/85 text-center">
                          {line.text}
                        </Text>
                      ))}
                    </View>
                  </Scroll>
                )}
              </View>
            ) : (
              <View class="flex-1 min-h-0" style={{ minHeight: 0 }}>
                {props.queueEntries.length === 0 ? (
                  <View class="flex-1 items-center justify-center px-6">
                    <Text class="text-sm text-muted-foreground">{t("music.queueEmpty")}</Text>
                  </View>
                ) : (
                  <Scroll class="flex-1" smoothWheel>
                    <View class="gap-1 py-1 pr-1">
                      {props.queueEntries.map((entry, index) => {
                        const isCurrent = entry.queueEntryId === activeEntryId();
                        return (
                          <View
                            class={
                              isCurrent
                                ? "flex-row items-center gap-2 rounded-lg border border-primary/50 bg-secondary px-3 py-2"
                                : "flex-row items-center gap-2 rounded-lg border border-transparent px-3 py-2 hover:bg-secondary/50"
                            }
                            style={transition()}
                          >
                            <View
                              class="flex-1 min-w-0 flex-row items-center gap-3"
                              role="button"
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
                                style={transition()}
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
      </View>
    </View>
  );
}
