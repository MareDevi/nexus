import { Image, linkedSignal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Slider } from "nsh-shadcn";
import { uiLayout } from "../../theme/layout";
import { contentMotion, transition } from "../../theme/motion";
import type { AudioEngineState, MusicQueueItem, RepeatMode } from "./types";

function svgIcon(body: string): string {
  const markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(markup)}`;
}

export const musicIcons = {
  play: svgIcon('<polygon points="6 3 20 12 6 21 6 3"/>'),
  pause: svgIcon(
    '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  ),
  previous: svgIcon(
    '<polygon points="19 20 9 12 19 4 19 20"/><line x1="5" x2="5" y1="19" y2="5"/>',
  ),
  next: svgIcon(
    '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>',
  ),
  shuffle: svgIcon(
    '<path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/>',
  ),
  repeat: svgIcon(
    '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  ),
  repeatOne: svgIcon(
    '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/>',
  ),
  lyrics: svgIcon(
    '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M7 8h10"/><path d="M7 12h8"/>',
  ),
  queue: svgIcon(
    '<line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/>',
  ),
  volume: svgIcon(
    '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/>',
  ),
  volumeMute: svgIcon(
    '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/>',
  ),
  expand: svgIcon(
    '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/>',
  ),
};

function formatMusicTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export interface MusicMiniDockProps {
  track: MusicQueueItem | null;
  coverUrl: string | null;
  status: AudioEngineState["status"];
  positionSeconds: number;
  durationSeconds: number;
  volume: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  qualityLabel?: string | null;
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSeek: (seconds: number) => void;
  onVolumeChange: (volume: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onExpand: () => void;
  onOpenLyrics: () => void;
  onOpenQueue: () => void;
  onStop?: () => void;
}

export function MusicMiniDock(props: MusicMiniDockProps) {
  const dockEntrance = contentMotion();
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

  const subtitle = () => {
    const track = props.track;
    if (!track) return "";
    const artists = track.artists?.filter(Boolean).join(", ") ?? "";
    return [artists, track.albumName ?? ""].filter(Boolean).join(" · ");
  };

  const quality = () => (props.qualityLabel ?? props.track?.qualityLabel ?? "").trim();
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

  return (
    <View
      class="absolute left-0 right-0 items-center"
      style={{
        bottom: uiLayout.music.miniDock.bottom,
        paddingLeft: uiLayout.music.miniDock.insetX,
        paddingRight: uiLayout.music.miniDock.insetX,
        pointerEvents: "box-none",
      }}
    >
      <View
        class="w-full flex-row items-center gap-4 rounded-2xl border border-border bg-card/95 px-4 shadow-xl"
        style={{
          height: uiLayout.music.miniDock.height,
          maxWidth: uiLayout.music.miniDock.maxWidth,
          pointerEvents: "auto",
          ...dockEntrance,
        }}
      >
        {/* Track summary: click to expand Now Playing */}
        <View
          class="flex-1 min-w-0 flex-row items-center gap-3 rounded-xl px-2 py-1 hover:bg-secondary/40"
          style={transition()}
          role="button"
          accessibilityLabel={t("music.expand")}
          onPress={props.onExpand}
        >
          <View
            class="shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-secondary"
            style={{
              width: uiLayout.music.miniDock.coverSize,
              height: uiLayout.music.miniDock.coverSize,
            }}
          >
            {props.coverUrl ? (
              <Image src={props.coverUrl} class="w-full h-full object-cover" />
            ) : (
              <Text class="text-xl text-muted-foreground">♪</Text>
            )}
          </View>

          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="flex-1 min-w-0 text-sm font-medium text-foreground line-clamp-1">
                {props.track?.name ?? t("music.nothingPlaying")}
              </Text>
              {quality() ? (
                <Text class="shrink-0 font-mono text-xs text-muted-foreground">{quality()}</Text>
              ) : null}
            </View>
            {subtitle() ? (
              <Text class="text-xs text-muted-foreground line-clamp-1">{subtitle()}</Text>
            ) : null}
          </View>
        </View>

        {/* Center: progress + transport */}
        <View class="min-w-0 flex-col gap-1" style={{ flexBasis: 0, flexGrow: 2 }}>
          <View class="flex-row items-center gap-2 min-w-0">
            <Text
              class="tabular-nums text-xs text-muted-foreground"
              style={{ minWidth: uiLayout.music.miniDock.timeMinWidth, textAlign: "right" }}
            >
              {formatMusicTime(displayPosition())}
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
                  if (typeof value === "number" && duration() > 0) {
                    props.onSeek(value);
                  }
                  scrubPreview.set(null);
                }}
              />
            </View>
            <Text
              class="tabular-nums text-xs text-muted-foreground"
              style={{ minWidth: uiLayout.music.miniDock.timeMinWidth }}
            >
              {formatMusicTime(duration())}
            </Text>
          </View>

          <View class="flex-row items-center justify-center gap-1">
            <Button
              class="rounded-full"
              style={transition()}
              icon={musicIcons.shuffle}
              variant={props.shuffle ? "secondary" : "ghost"}
              size="icon-sm"
              accessibilityLabel={t("music.shuffle")}
              accessibilityState={{ pressed: props.shuffle }}
              disabled={!hasTrack()}
              onPress={props.onToggleShuffle}
            />
            <Button
              class="rounded-full"
              style={transition()}
              icon={musicIcons.previous}
              variant="ghost"
              size="icon-sm"
              accessibilityLabel={t("music.previous")}
              disabled={!hasTrack()}
              onPress={props.onPrevious}
            />
            <Button
              class="rounded-full"
              style={{
                ...transition(),
                width: uiLayout.music.miniDock.playButtonSize,
                height: uiLayout.music.miniDock.playButtonSize,
                borderRadius: uiLayout.music.miniDock.playButtonRadius,
              }}
              icon={playIcon()}
              variant="default"
              size="icon-sm"
              accessibilityLabel={playLabel()}
              disabled={!hasTrack()}
              onPress={props.onTogglePlay}
            />
            <Button
              class="rounded-full"
              style={transition()}
              icon={musicIcons.next}
              variant="ghost"
              size="icon-sm"
              accessibilityLabel={t("music.next")}
              disabled={!hasTrack()}
              onPress={props.onNext}
            />
            <Button
              class="rounded-full"
              style={transition()}
              icon={repeatIcon()}
              variant={props.repeatMode !== "off" ? "secondary" : "ghost"}
              size="icon-sm"
              accessibilityLabel={repeatLabel()}
              disabled={!hasTrack()}
              onPress={props.onCycleRepeat}
            />
          </View>
        </View>

        {/* Right: quick actions */}
        <View class="shrink-0 flex-row items-center gap-1">
          <Button
            class="rounded-full"
            style={transition()}
            icon={musicIcons.lyrics}
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("music.lyrics")}
            disabled={!hasTrack()}
            onPress={props.onOpenLyrics}
          />
          <Button
            class="rounded-full"
            style={transition()}
            icon={musicIcons.queue}
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("music.queue")}
            disabled={!hasTrack()}
            onPress={props.onOpenQueue}
          />
          <View class="flex-row items-center gap-1 mx-1">
            <Button
              class="rounded-full"
              style={transition()}
              icon={props.volume <= 0 ? musicIcons.volumeMute : musicIcons.volume}
              variant="ghost"
              size="icon-sm"
              accessibilityLabel={props.volume <= 0 ? t("music.unmute") : t("music.mute")}
              onPress={() => props.onVolumeChange(props.volume <= 0 ? 100 : 0)}
            />
            <View style={{ width: uiLayout.music.miniDock.volumeWidth }}>
              <Slider
                value={[Math.min(100, Math.max(0, props.volume))]}
                min={0}
                max={100}
                step={2}
                accessibilityLabel={t("music.volume")}
                onValueChange={(e) => {
                  const value = e.value[0];
                  if (typeof value === "number") props.onVolumeChange(value);
                }}
              />
            </View>
          </View>
          <Button
            class="rounded-full"
            style={transition()}
            icon={musicIcons.expand}
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("music.expand")}
            onPress={props.onExpand}
          />
          {props.onStop ? (
            <Button
              class="rounded-full"
              style={transition()}
              icon="x"
              variant="ghost"
              size="icon-sm"
              accessibilityLabel={t("music.stop")}
              onPress={props.onStop}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}
