import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button } from "nsh-shadcn";
import { ticksToSeconds } from "../../lib/mediabrowser/playback";
import type { MusicTrack } from "../../lib/mediabrowser/music";
import { transition } from "../../theme/motion";

interface DiscGroup {
  disc: number;
  tracks: MusicTrack[];
}

function groupTracksByDisc(tracks: MusicTrack[]): DiscGroup[] {
  const buckets = new Map<number, MusicTrack[]>();
  for (const track of tracks) {
    const disc =
      typeof track.ParentIndexNumber === "number" && Number.isFinite(track.ParentIndexNumber)
        ? track.ParentIndexNumber
        : 1;
    const bucket = buckets.get(disc);
    if (bucket) bucket.push(track);
    else buckets.set(disc, [track]);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([disc, groupTracks]) => ({ disc, tracks: groupTracks }));
}

function trackArtistLine(track: MusicTrack): string {
  if (track.Artists && track.Artists.length > 0) {
    return track.Artists.filter(Boolean).join(", ");
  }
  const itemArtists = track.ArtistItems?.map((artist) => artist.Name).filter(Boolean) ?? [];
  if (itemArtists.length > 0) return itemArtists.join(", ");
  return track.AlbumArtist ?? "";
}

function formatTrackDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export interface MusicTrackListProps {
  tracks: MusicTrack[];
  currentTrackId?: string | null;
  onPlay: (track: MusicTrack) => void;
  onToggleFavorite?: (track: MusicTrack, favorite: boolean) => void;
  onPlayNext?: (track: MusicTrack) => void;
  onAppendToQueue?: (track: MusicTrack) => void;
  onAddToPlaylist?: (track: MusicTrack) => void;
  onRemoveFromPlaylist?: (track: MusicTrack) => void;
}

export function MusicTrackList(props: MusicTrackListProps) {
  const groups = () => groupTracksByDisc(props.tracks);

  const isCompilation = () => {
    const names = new Set<string>();
    for (const track of props.tracks) {
      const artist = trackArtistLine(track);
      if (artist) names.add(artist);
      if (names.size > 1) return true;
    }
    return false;
  };

  const renderTrackRow = (track: MusicTrack) => {
    const trackId = track.Id;
    const isCurrent = () => props.currentTrackId === trackId;
    const isFavorite = Boolean(track.UserData?.IsFavorite);
    const artistLine = trackArtistLine(track);
    const trackNumber =
      typeof track.IndexNumber === "number" && Number.isFinite(track.IndexNumber)
        ? String(track.IndexNumber).padStart(2, "0")
        : "—";

    return (
      <View
        class={
          isCurrent()
            ? "flex-row items-center gap-2 rounded-lg border border-primary/40 bg-secondary/70 px-3 py-2"
            : "flex-row items-center gap-2 rounded-lg border border-transparent px-3 py-2 hover:bg-secondary/50"
        }
        style={transition("colors, opacity")}
      >
        <View
          class={
            isCurrent()
              ? "w-1 h-4 shrink-0 rounded-full bg-primary"
              : "w-1 h-4 shrink-0 rounded-full bg-transparent"
          }
          style={transition("background-color, opacity")}
        />
        <View
          class="flex-1 min-w-0 flex-row items-center gap-3"
          role="button"
          focusable
          accessibilityLabel={t("music.playTrack", { title: track.Name })}
          onPress={() => props.onPlay(track)}
        >
          <Text class="w-8 shrink-0 text-right tabular-nums text-xs text-muted-foreground">
            {trackNumber}
          </Text>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text
              class={
                isCurrent()
                  ? "text-sm font-semibold text-primary line-clamp-1"
                  : "text-sm font-medium text-foreground line-clamp-1"
              }
              style={transition("colors, opacity")}
            >
              {track.Name}
            </Text>
            {isCompilation() && artistLine ? (
              <Text class="text-xs text-muted-foreground line-clamp-1">{artistLine}</Text>
            ) : null}
          </View>
          <Text class="w-12 shrink-0 text-right tabular-nums text-xs text-muted-foreground">
            {formatTrackDuration(ticksToSeconds(track.RunTimeTicks))}
          </Text>
        </View>

        <View class="shrink-0 flex-row items-center gap-0.5">
          {props.onToggleFavorite ? (
            <Button
              style={transition("colors, opacity, transform")}
              icon="heart"
              variant={isFavorite ? "secondary" : "ghost"}
              size="icon-xs"
              accessibilityLabel={isFavorite ? t("music.unfavorite") : t("music.favorite")}
              accessibilityState={{ checked: isFavorite }}
              onPress={() => props.onToggleFavorite?.(track, !isFavorite)}
            />
          ) : null}
          {props.onPlayNext ? (
            <Button
              style={transition("colors, opacity, transform")}
              icon="forward"
              variant="ghost"
              size="icon-xs"
              accessibilityLabel={t("music.playNext")}
              onPress={() => props.onPlayNext?.(track)}
            />
          ) : null}
          {props.onAppendToQueue ? (
            <Button
              style={transition("colors, opacity, transform")}
              icon="gallery-vertical-end"
              variant="ghost"
              size="icon-xs"
              accessibilityLabel={t("music.appendToQueue")}
              onPress={() => props.onAppendToQueue?.(track)}
            />
          ) : null}
          {props.onAddToPlaylist ? (
            <Button
              style={transition("colors, opacity, transform")}
              icon="plus"
              variant="ghost"
              size="icon-xs"
              accessibilityLabel={t("music.addToPlaylist")}
              onPress={() => props.onAddToPlaylist?.(track)}
            />
          ) : null}
          {props.onRemoveFromPlaylist ? (
            <Button
              style={transition("colors, opacity, transform")}
              icon="trash-2"
              variant="ghost"
              size="icon-xs"
              accessibilityLabel={t("music.removeFromPlaylist")}
              onPress={() => props.onRemoveFromPlaylist?.(track)}
            />
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View class="w-full gap-1">
      {props.tracks.length === 0 ? (
        <View class="items-center justify-center py-10">
          <Text class="text-sm text-muted-foreground">{t("music.noTracks")}</Text>
        </View>
      ) : (
        groups().map((group) => (
          <View class="w-full gap-1">
            {groups().length > 1 ? (
              <Text class="px-3 pt-3 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t("music.discNumber", { number: group.disc })}
              </Text>
            ) : null}
            {group.tracks.map(renderTrackRow)}
          </View>
        ))
      )}
    </View>
  );
}
