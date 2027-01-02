import { computed, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button } from "nsh-shadcn";
import { ticksToSeconds } from "../../lib/mediabrowser/playback";
import type { MusicTrack } from "../../lib/mediabrowser/music";
import { transition } from "../../theme/motion";

interface DiscGroup {
  disc: number;
  tracks: MusicTrack[];
  startIndex: number;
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
  let startIndex = 0;
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([disc, groupTracks]) => {
      const group: DiscGroup = { disc, tracks: groupTracks, startIndex };
      startIndex += groupTracks.length;
      return group;
    });
}

function trackArtistLine(track: MusicTrack): string {
  if (track.Artists && track.Artists.length > 0) {
    return track.Artists.filter(Boolean).join(", ");
  }
  const itemArtists = track.ArtistItems?.map((artist) => artist.Name).filter(Boolean) ?? [];
  if (itemArtists.length > 0) return itemArtists.join(", ");
  return track.AlbumArtist ?? "";
}

function trackAlbumArtistLine(track: MusicTrack): string {
  const albumArtists = track.AlbumArtists?.map((artist) => artist?.Name).filter(Boolean) ?? [];
  if (albumArtists.length > 0) return albumArtists.join(", ");
  return (track.AlbumArtist ?? "").trim();
}

function uniformArtistLine(tracks: MusicTrack[]): string {
  const names = new Set<string>();
  for (const track of tracks) {
    const line = trackArtistLine(track).trim();
    if (line) names.add(line);
    if (names.size > 1) return "";
  }
  return names.size === 1 ? Array.from(names)[0]! : "";
}

function formatTrackDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export interface MusicTrackListProps {
  tracks: MusicTrack[];
  currentTrackId?: string | null;
  albumArtist?: string;
  onPlay: (track: MusicTrack) => void;
  onToggleFavorite?: (track: MusicTrack, favorite: boolean) => void;
  onPlayNext?: (track: MusicTrack) => void;
  onAppendToQueue?: (track: MusicTrack) => void;
  onAddToPlaylist?: (track: MusicTrack) => void;
  onRemoveFromPlaylist?: (track: MusicTrack) => void;
}

interface MusicTrackRowProps {
  track: () => MusicTrack;
  rowIndex: () => number;
  currentTrackId?: string | null;
  albumArtist: string;
  onPlay: (track: MusicTrack) => void;
  onToggleFavorite?: (track: MusicTrack, favorite: boolean) => void;
  onPlayNext?: (track: MusicTrack) => void;
  onAppendToQueue?: (track: MusicTrack) => void;
  onAddToPlaylist?: (track: MusicTrack) => void;
  onRemoveFromPlaylist?: (track: MusicTrack) => void;
}

function MusicTrackRow(props: MusicTrackRowProps) {
  const isCurrent = computed(() => props.currentTrackId === props.track().Id);
  const isFavorite = computed(() => props.track().UserData?.IsFavorite === true);
  const artistLine = computed(() => trackArtistLine(props.track()).trim());
  const showArtist = computed(() => {
    const line = artistLine();
    return Boolean(line) && line !== props.albumArtist;
  });
  const trackNumber = computed(() => {
    const track = props.track();
    if (typeof track.IndexNumber === "number" && Number.isFinite(track.IndexNumber)) {
      return String(track.IndexNumber);
    }
    return String(props.rowIndex() + 1);
  });
  const rowClass = computed(() =>
    isCurrent()
      ? "flex-row items-center gap-2 rounded-lg bg-secondary/70 px-3 py-2 hover:bg-secondary/70"
      : `flex-row items-center gap-2 rounded-lg px-3 py-2 hover:bg-secondary/50 ${
          props.rowIndex() % 2 === 0 ? "bg-secondary/25" : "bg-transparent"
        }`,
  );
  const indicatorClass = computed(() =>
    isCurrent()
      ? "w-1 h-4 shrink-0 rounded-sm bg-primary"
      : "w-1 h-4 shrink-0 rounded-sm bg-transparent",
  );
  const titleClass = computed(() =>
    isCurrent()
      ? "text-sm font-semibold text-primary line-clamp-1"
      : "text-sm font-medium text-foreground line-clamp-1",
  );

  return (
    <View class={rowClass()} style={transition("colors, opacity")}>
      <View class={indicatorClass()} style={transition("background-color, opacity")} />
      <View
        class="flex-1 min-w-0 flex-row items-center gap-3"
        role="button"
        focusable
        accessibilityLabel={t("music.playTrack", { title: props.track().Name })}
        onPress={() => props.onPlay(props.track())}
      >
        <Text class="w-6 shrink-0 text-right tabular-nums text-xs text-muted-foreground">
          {trackNumber()}
        </Text>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class={titleClass()} style={transition("colors, opacity")}>
            {props.track().Name}
          </Text>
          {showArtist() ? (
            <Text class="text-xs text-muted-foreground line-clamp-1">{artistLine()}</Text>
          ) : null}
        </View>
      </View>

      <View class="shrink-0 flex-row items-center gap-0.5">
        {props.onToggleFavorite ? (
          <Button
            style={transition("colors, opacity, transform")}
            icon="heart"
            variant={isFavorite() ? "secondary" : "ghost"}
            size="icon-xs"
            accessibilityLabel={isFavorite() ? t("music.unfavorite") : t("music.favorite")}
            accessibilityState={{ checked: isFavorite() }}
            onPress={() => props.onToggleFavorite?.(props.track(), !isFavorite())}
          />
        ) : null}
        {props.onPlayNext ? (
          <Button
            style={transition("colors, opacity, transform")}
            icon="forward"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("music.playNext")}
            onPress={() => props.onPlayNext?.(props.track())}
          />
        ) : null}
        {props.onAppendToQueue ? (
          <Button
            style={transition("colors, opacity, transform")}
            icon="gallery-vertical-end"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("music.appendToQueue")}
            onPress={() => props.onAppendToQueue?.(props.track())}
          />
        ) : null}
        {props.onAddToPlaylist ? (
          <Button
            style={transition("colors, opacity, transform")}
            icon="plus"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("music.addToPlaylist")}
            onPress={() => props.onAddToPlaylist?.(props.track())}
          />
        ) : null}
        {props.onRemoveFromPlaylist ? (
          <Button
            style={transition("colors, opacity, transform")}
            icon="trash-2"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("music.removeFromPlaylist")}
            onPress={() => props.onRemoveFromPlaylist?.(props.track())}
          />
        ) : null}
      </View>
      <Text class="w-12 shrink-0 text-right font-mono tabular-nums text-xs text-muted-foreground">
        {formatTrackDuration(ticksToSeconds(props.track().RunTimeTicks))}
      </Text>
    </View>
  );
}

export function MusicTrackList(props: MusicTrackListProps) {
  const groups = computed(() => groupTracksByDisc(props.tracks));
  const tracksEmpty = computed(() => props.tracks.length === 0);
  const multiDisc = computed(() => groups().length > 1);
  const albumArtistLabel = computed(() => {
    const provided = props.albumArtist?.trim();
    if (provided) return provided;
    for (const track of props.tracks) {
      const line = trackAlbumArtistLine(track);
      if (line) return line;
    }
    return uniformArtistLine(props.tracks);
  });

  return (
    <View class="w-full gap-1">
      {tracksEmpty() ? (
        <View class="items-center justify-center py-10">
          <Text class="text-sm text-muted-foreground">{t("music.noTracks")}</Text>
        </View>
      ) : (
        <Each of={groups()} key={(group) => group.disc}>
          {(group) => (
            <View class="w-full gap-1">
              {multiDisc() ? (
                <Text class="px-3 pt-3 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {t("music.discNumber", { number: group().disc })}
                </Text>
              ) : null}
              <Each of={group().tracks} key={(track) => track.PlaylistItemId ?? track.Id}>
                {(track, localIndex) => {
                  const rowIndex = () => group().startIndex + localIndex();
                  return (
                    <MusicTrackRow
                      track={track}
                      rowIndex={rowIndex}
                      currentTrackId={props.currentTrackId}
                      albumArtist={albumArtistLabel()}
                      onPlay={props.onPlay}
                      onToggleFavorite={props.onToggleFavorite}
                      onPlayNext={props.onPlayNext}
                      onAppendToQueue={props.onAppendToQueue}
                      onAddToPlaylist={props.onAddToPlaylist}
                      onRemoveFromPlaylist={props.onRemoveFromPlaylist}
                    />
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      )}
    </View>
  );
}
