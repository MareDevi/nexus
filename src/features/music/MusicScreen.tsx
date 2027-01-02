import { computed, Image, Scroll, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Tab, Tabs } from "nsh/base";
import { Button, Input, PopoverContent, Select, Separator, Spinner } from "nsh-shadcn";
import { MotionPopover } from "../../components/MotionPopover";
import type {
  MusicAlbum,
  MusicArtist,
  MusicPlaylist,
  MusicTrack,
} from "../../lib/mediabrowser/music";
import { ticksToSeconds } from "../../lib/mediabrowser/playback";
import { uiLayout } from "../../theme/layout";
import { cardFeedback, musicViewTransition, reducedMotion, transition } from "../../theme/motion";
import { musicIcons } from "./MusicMiniDock";
import { MusicPlaylistDialog } from "./MusicPlaylistDialog";
import { MusicTrackList } from "./MusicTrackList";
import {
  activeMusicDetail,
  addTrackToPlaylistAction,
  albums,
  appendTrackToQueue,
  artists,
  closeMusicDetail,
  createPlaylistAction,
  currentTrack,
  favoriteTracks,
  musicError,
  musicFilterQuery,
  musicImageUrl,
  musicLoading,
  musicServers,
  musicSortBy,
  musicSubTab,
  musicViews,
  openAlbumDetail,
  openArtistDetail,
  openPlaylistDetail,
  playAlbumAt,
  playNextTrack,
  playPlaylistAt,
  playSingleTrack,
  playlistReadOnlyByServer,
  playlists,
  refreshMusicBrowse,
  refreshMusicDiscovery,
  removeTrackFromPlaylistAction,
  selectMusicServer,
  selectMusicView,
  selectedMusicServer,
  selectedMusicServerId,
  selectedMusicViewId,
  setMusicFilterQuery,
  setMusicSortBy,
  setMusicSubTab,
  shuffleEnabled,
  toggleShuffle,
  toggleTrackFavorite,
  tracks,
  type MusicSubTab,
} from "./store";

const SUB_TABS: readonly MusicSubTab[] = [
  "albums",
  "artists",
  "tracks",
  "playlists",
  "favorites",
];

const META_PILL_CLASS =
  "rounded-md border border-border/40 bg-secondary/50 px-2.5 py-0.5 text-xs text-foreground/80";

function subTabLabel(tab: MusicSubTab): string {
  if (tab === "albums") return t("music.albums");
  if (tab === "artists") return t("music.artists");
  if (tab === "tracks") return t("music.tracks");
  if (tab === "playlists") return t("music.playlists");
  return t("common.favorites");
}

function artistNames(refs?: Array<{ Name?: string }>): string {
  return (refs ?? [])
    .map((ref) => ref?.Name)
    .filter((name): name is string => Boolean(name && name.trim()))
    .join(", ");
}

function albumArtistLine(album: MusicAlbum): string {
  return (
    artistNames(album.AlbumArtists) ||
    artistNames(album.ArtistItems) ||
    (album.Artists ?? []).filter(Boolean).join(", ") ||
    album.AlbumArtist ||
    ""
  );
}

function albumSubtitle(album: MusicAlbum): string {
  const artist = albumArtistLine(album);
  const year =
    typeof album.ProductionYear === "number" && album.ProductionYear > 0
      ? String(album.ProductionYear)
      : "";
  const count =
    typeof album.ChildCount === "number" && album.ChildCount > 0
      ? t("music.tracksCount", { count: album.ChildCount })
      : "";
  return [artist, year, count].filter(Boolean).join(" · ");
}

function artistSubtitle(artist: MusicArtist): string {
  const parts: string[] = [];
  if (typeof artist.AlbumCount === "number" && artist.AlbumCount > 0) {
    parts.push(t("music.albumsCount", { count: artist.AlbumCount }));
  }
  if (typeof artist.SongCount === "number" && artist.SongCount > 0) {
    parts.push(t("music.tracksCount", { count: artist.SongCount }));
  }
  return parts.join(" · ");
}

function playlistSubtitle(playlist: MusicPlaylist): string {
  return typeof playlist.ChildCount === "number" && playlist.ChildCount >= 0
    ? t("music.playlistTracks", { count: playlist.ChildCount })
    : "";
}

function sortOptions() {
  return [
    { value: "SortName", title: t("library.name") },
    { value: "ProductionYear", title: t("library.year") },
    { value: "DateCreated", title: t("library.date") },
  ];
}

export function MusicScreen() {
  const detailMotion = musicViewTransition(() => {
    const detail = activeMusicDetail();
    if (!detail) return "root";
    const id =
      detail.kind === "album"
        ? detail.album.Id
        : detail.kind === "artist"
          ? detail.artist.Id
          : detail.playlist.Id;
    return `${detail.kind}:${id}`;
  });
  const tabBodyMotion = musicViewTransition(() => musicSubTab());
  const isDetailOpen = computed(() => Boolean(activeMusicDetail()));
  const playlistDialogOpen = signal(false);
  const playlistDialogTrackIds = signal<string[]>([]);
  const playlistDialogError = signal<string | null>(null);
  const playlistDialogCreating = signal(false);
  const serverMenuOpen = signal(false);

  const gridColumns = computed(() => {
    const width = windowSize().width;
    const layout = uiLayout.music.screen;
    return Math.max(
      1,
      Math.floor(
        (width - layout.gutter * 2 + layout.gridGap) / (layout.cardMinWidth + layout.gridGap),
      ),
    );
  });

  const cardWidth = computed(() => {
    const width = windowSize().width;
    const layout = uiLayout.music.screen;
    const columns = gridColumns();
    return Math.max(
      layout.cardMinWidth,
      Math.floor(
        (width - layout.gutter * 2 - (columns - 1) * layout.gridGap) / columns,
      ),
    );
  });

  function sourceServerId(): string {
    return selectedMusicServer()?.id ?? selectedMusicServerId();
  }

  function isPlaylistReadOnly(): boolean {
    const id = sourceServerId();
    return id ? playlistReadOnlyByServer()[id] === true : false;
  }

  function coverFor(itemId: string | undefined, tag: string | undefined): string | null {
    return musicImageUrl(itemId, tag, selectedMusicServer()?.server);
  }

  function serverTriggerLabel(): string {
    const entry = selectedMusicServer();
    if (!entry) return t("music.library");
    const view = entry.views.find((candidate) => candidate.Id === selectedMusicViewId());
    if (entry.views.length > 1 && view) return `${entry.name} · ${view.Name}`;
    return entry.name;
  }

  function openAddToPlaylist(track: MusicTrack) {
    playlistDialogTrackIds.set([track.Id]);
    playlistDialogError.set(null);
    playlistDialogOpen.set(true);
  }

  function openAddTracksToPlaylist(list: MusicTrack[]) {
    if (list.length === 0) return;
    playlistDialogTrackIds.set(list.map((track) => track.Id));
    playlistDialogError.set(null);
    playlistDialogOpen.set(true);
  }

  function openNewPlaylist() {
    playlistDialogTrackIds.set([]);
    playlistDialogError.set(null);
    playlistDialogOpen.set(true);
  }

  function closePlaylistDialog() {
    playlistDialogOpen.set(false);
    playlistDialogError.set(null);
  }

  async function handleSelectPlaylist(playlistId: string) {
    const ids = playlistDialogTrackIds();
    if (ids.length === 0) {
      playlistDialogOpen.set(false);
      return;
    }
    const result = await addTrackToPlaylistAction(playlistId, ids);
    if (result.ok || result.readOnly) {
      playlistDialogOpen.set(false);
      playlistDialogError.set(null);
    } else {
      playlistDialogError.set(result.error ?? null);
    }
  }

  async function handleCreatePlaylist(name: string) {
    playlistDialogCreating.set(true);
    const result = await createPlaylistAction(name, playlistDialogTrackIds());
    playlistDialogCreating.set(false);
    if (result.ok || result.readOnly) {
      playlistDialogOpen.set(false);
      playlistDialogError.set(null);
    } else {
      playlistDialogError.set(result.error ?? null);
    }
  }

  function retryBrowse() {
    if (musicServers().length > 0) void refreshMusicBrowse();
    else void refreshMusicDiscovery();
  }

  function retryDetail() {
    const detail = activeMusicDetail();
    if (!detail) return;
    if (detail.kind === "album") void openAlbumDetail(detail.album, sourceServerId());
    else if (detail.kind === "artist") void openArtistDetail(detail.artist, sourceServerId());
    else void openPlaylistDetail(detail.playlist, sourceServerId());
  }

  function shuffleSource(): MusicTrack[] {
    if (musicSubTab() === "tracks") return tracks();
    if (musicSubTab() === "favorites") return favoriteTracks();
    return [];
  }

  function handleShuffleAll() {
    const list = shuffleSource();
    if (list.length === 0) return;
    if (!shuffleEnabled()) toggleShuffle();
    const start = Math.floor(Math.random() * list.length);
    void playPlaylistAt(list, start, sourceServerId());
  }

  function renderAlbumGrid(list: MusicAlbum[]) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(album) => album.Id}>
          {(album) => {
            const cover = () => coverFor(album().Id, album().ImageTags?.Primary);
            const subtitle = () => albumSubtitle(album());
            return (
              <View
                class="gap-2"
                style={{ width: cardWidth(), ...transition("opacity") }}
                role="button"
                focusable
                hoverStyle={cardFeedback.hover}
                activeStyle={cardFeedback.pressed}
                focusVisibleStyle={cardFeedback.focus}
                accessibilityLabel={album().Name}
                onPress={() => void openAlbumDetail(album(), sourceServerId())}
              >
                <View
                  class="w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-secondary"
                  style={{ height: cardWidth(), ...transition("border-color, background-color") }}
                >
                  {cover() ? (
                    <Image src={cover()!} class="w-full h-full object-cover" />
                  ) : (
                    <Text class="text-4xl text-muted-foreground">♪</Text>
                  )}
                </View>
                <View class="gap-1">
                  <Text class="text-sm font-medium text-foreground line-clamp-1">
                    {album().Name}
                  </Text>
                  {subtitle() ? (
                    <Text class="text-xs text-muted-foreground line-clamp-1">{subtitle()}</Text>
                  ) : null}
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    );
  }

  function renderArtistGrid(list: MusicArtist[]) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(artist) => artist.Id}>
          {(artist) => {
            const cover = () => coverFor(artist().Id, artist().ImageTags?.Primary);
            const subtitle = () => artistSubtitle(artist());
            return (
              <View
                class="gap-2"
                style={{ width: cardWidth(), ...transition("opacity") }}
                role="button"
                focusable
                hoverStyle={cardFeedback.hover}
                activeStyle={cardFeedback.pressed}
                focusVisibleStyle={cardFeedback.focus}
                accessibilityLabel={artist().Name}
                onPress={() => void openArtistDetail(artist(), sourceServerId())}
              >
                <View
                  class="w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-secondary"
                  style={{ height: cardWidth(), ...transition("border-color, background-color") }}
                >
                  {cover() ? (
                    <Image src={cover()!} class="w-full h-full object-cover" />
                  ) : (
                    <Text class="text-4xl text-muted-foreground">♪</Text>
                  )}
                </View>
                <View class="gap-1">
                  <Text class="text-sm font-medium text-foreground line-clamp-1">
                    {artist().Name}
                  </Text>
                  {subtitle() ? (
                    <Text class="text-xs text-muted-foreground line-clamp-1">{subtitle()}</Text>
                  ) : null}
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    );
  }

  function renderPlaylistGrid(list: MusicPlaylist[]) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(playlist) => playlist.Id}>
          {(playlist) => {
            const cover = () => coverFor(playlist().Id, playlist().ImageTags?.Primary);
            const subtitle = () => playlistSubtitle(playlist());
            return (
              <View
                class="gap-2"
                style={{ width: cardWidth(), ...transition("opacity") }}
                role="button"
                focusable
                hoverStyle={cardFeedback.hover}
                activeStyle={cardFeedback.pressed}
                focusVisibleStyle={cardFeedback.focus}
                accessibilityLabel={playlist().Name}
                onPress={() => void openPlaylistDetail(playlist(), sourceServerId())}
              >
                <View
                  class="w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-secondary"
                  style={{ height: cardWidth(), ...transition("border-color, background-color") }}
                >
                  {cover() ? (
                    <Image src={cover()!} class="w-full h-full object-cover" />
                  ) : (
                    <Text class="text-4xl text-muted-foreground">♪</Text>
                  )}
                </View>
                <View class="gap-1">
                  <Text class="text-sm font-medium text-foreground line-clamp-1">
                    {playlist().Name}
                  </Text>
                  {subtitle() ? (
                    <Text class="text-xs text-muted-foreground line-clamp-1">{subtitle()}</Text>
                  ) : null}
                </View>
              </View>
            );
          }}
        </Each>
      </View>
    );
  }

  function renderTrackList(
    list: MusicTrack[],
    onPlay: (track: MusicTrack) => void,
    onRemoveFromPlaylist?: (track: MusicTrack) => void,
    albumArtist?: string,
  ) {
    return (
      <MusicTrackList
        tracks={list}
        albumArtist={albumArtist}
        currentTrackId={currentTrack()?.itemId}
        onPlay={onPlay}
        onToggleFavorite={(track) => void toggleTrackFavorite(track, sourceServerId())}
        onPlayNext={(track) => {
          playNextTrack(track, sourceServerId());
        }}
        onAppendToQueue={(track) => {
          appendTrackToQueue(track, sourceServerId());
        }}
        onAddToPlaylist={isPlaylistReadOnly() ? undefined : openAddToPlaylist}
        onRemoveFromPlaylist={onRemoveFromPlaylist}
      />
    );
  }

  function renderLoadingState() {
    return (
      <View class="w-full items-center justify-center gap-3 py-16">
        <Spinner />
        <Text class="text-sm text-muted-foreground">{t("music.loading")}</Text>
      </View>
    );
  }

  function renderErrorState(onRetry: () => void) {
    return (
      <View class="w-full items-center justify-center gap-3 py-16">
        <Text class="text-sm text-destructive text-center">{musicError()}</Text>
        <Button
          style={transition()}
          label={t("music.retry")}
          variant="outline"
          size="sm"
          onPress={onRetry}
        />
      </View>
    );
  }

  function renderEmptyState() {
    const message =
      musicServers().length === 0 ? t("music.noMusicLibraries") : t("music.noResults");
    return (
      <View class="w-full items-center justify-center gap-3 py-16">
        <Text class="text-base font-medium text-foreground">{message}</Text>
        {musicServers().length === 0 ? (
          <Button
            style={transition()}
            label={t("music.retry")}
            variant="outline"
            size="sm"
            onPress={retryBrowse}
          />
        ) : null}
      </View>
    );
  }

  function renderServerSwitcher() {
    return (
      <MotionPopover
        open={serverMenuOpen()}
        onOpenChange={(e) => serverMenuOpen.set(e.open)}
        placement="bottom"
        align="end"
        offset={uiLayout.music.screen.popoverOffset}
        trigger={
          <Button
            style={transition()}
            label={serverTriggerLabel()}
            icon="chevron-down"
            variant="ghost"
            size="sm"
            accessibilityLabel={t("music.library")}
            onPress={() => serverMenuOpen.set(!serverMenuOpen())}
          />
        }
      >
        <PopoverContent class="p-2" style={{ width: uiLayout.music.screen.serverMenuWidth }}>
          <Scroll style={{ maxHeight: uiLayout.music.screen.serverMenuMaxListHeight }} smoothWheel>
            <View class="gap-1">
              <Each of={musicServers()} key={(entry) => entry.id}>
                {(entry) => {
                  const selected = () => entry().id === selectedMusicServer()?.id;
                  return (
                    <View
                      class={
                        selected()
                          ? "rounded-md bg-secondary px-2.5 py-2"
                          : "rounded-md px-2.5 py-2 hover:bg-accent"
                      }
                      style={transition("background-color")}
                      role="button"
                      accessibilityLabel={entry().name}
                      onPress={() => {
                        serverMenuOpen.set(false);
                        void selectMusicServer(entry().id);
                      }}
                    >
                      <Text class="text-sm font-medium text-popover-foreground line-clamp-1">
                        {entry().name}
                      </Text>
                    </View>
                  );
                }}
              </Each>
              {musicViews().length > 1 ? (
                <View class="gap-1 border-t border-border/70 pt-1">
                  <Each of={musicViews()} key={(view) => view.Id}>
                    {(view) => {
                      const selected = () => view().Id === selectedMusicViewId();
                      return (
                        <View
                          class={
                            selected()
                              ? "rounded-md bg-secondary px-2.5 py-2"
                              : "rounded-md px-2.5 py-2 hover:bg-accent"
                          }
                          style={transition("background-color")}
                          role="button"
                          accessibilityLabel={view().Name}
                          onPress={() => {
                            serverMenuOpen.set(false);
                            void selectMusicView(view().Id);
                          }}
                        >
                          <Text
                            class={
                              selected()
                                ? "text-sm font-medium text-primary line-clamp-1"
                                : "text-sm font-medium text-popover-foreground line-clamp-1"
                            }
                          >
                            {view().Name}
                          </Text>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              ) : null}
            </View>
          </Scroll>
        </PopoverContent>
      </MotionPopover>
    );
  }

  function renderBrowseContent() {
    if (musicError()) return renderErrorState(retryBrowse);
    const tab = musicSubTab();
    const listEmpty =
      tab === "albums"
        ? albums().length === 0
        : tab === "artists"
          ? artists().length === 0
          : tab === "tracks"
            ? tracks().length === 0
            : tab === "playlists"
              ? playlists().length === 0
              : favoriteTracks().length === 0;
    if (musicLoading() && listEmpty) return renderLoadingState();
    if (listEmpty) return renderEmptyState();

    if (tab === "albums") return renderAlbumGrid(albums());
    if (tab === "artists") return renderArtistGrid(artists());
    if (tab === "playlists") return renderPlaylistGrid(playlists());
    if (tab === "tracks") {
      return renderTrackList(tracks(), (track) => {
        void playSingleTrack(track, sourceServerId());
      });
    }
    return renderTrackList(favoriteTracks(), (track) => {
      void playSingleTrack(track, sourceServerId());
    });
  }

  function renderBrowse() {
    return (
      <View class="w-full gap-4">
        <View class="w-full flex-row flex-wrap items-center justify-between gap-4">
          <Tabs
            orientation="horizontal"
            class="flex-row items-center gap-1 rounded-xl border border-border bg-card/85 p-1"
            indicatorClass={reducedMotion() ? null : "inset-y-1 rounded-lg bg-secondary"}
          >
            {SUB_TABS.map((tab) => {
              const selected = () => musicSubTab() === tab;
              return (
                <Tab
                  selected={selected()}
                  class={`h-8 px-3.5 items-center justify-center rounded-lg focus-visible:ring-2 focus-visible:ring-ring active:opacity-70 ${
                    selected() ? (reducedMotion() ? "bg-secondary" : "") : "hover:bg-accent/40"
                  }`}
                  style={transition("opacity")}
                  onPress={() => void setMusicSubTab(tab)}
                >
                  <Text
                    class={
                      selected()
                        ? "text-sm font-semibold text-secondary-foreground"
                        : "text-sm font-normal text-foreground/80"
                    }
                  >
                    {subTabLabel(tab)}
                  </Text>
                </Tab>
              );
            })}
          </Tabs>

          <View class="flex-row flex-wrap items-center gap-2">
            {renderServerSwitcher()}
            <View style={{ width: uiLayout.music.screen.searchWidth }}>
              <Input
                value={musicFilterQuery()}
                placeholder={t("music.searchPlaceholder")}
                accessibilityLabel={t("music.searchPlaceholder")}
                onChange={(event) => void setMusicFilterQuery(event.value)}
              />
            </View>
            <View style={{ width: uiLayout.music.screen.sortWidth }}>
              <Select
                items={sortOptions()}
                value={musicSortBy()}
                size="sm"
                accessibilityLabel={t("library.order")}
                onValueChange={(event) => {
                  if (event.value) void setMusicSortBy(event.value);
                }}
              />
            </View>
            {musicSubTab() === "playlists" && !isPlaylistReadOnly() ? (
              <Button
                style={transition()}
                label={t("music.newPlaylist")}
                icon="plus"
                variant="outline"
                size="sm"
                onPress={openNewPlaylist}
              />
            ) : null}
            <Button
              style={transition()}
              label={t("music.shuffle")}
              icon={musicIcons.shuffle}
              variant="default"
              size="sm"
              disabled={shuffleSource().length === 0}
              onPress={handleShuffleAll}
            />
          </View>
        </View>
        <Separator />
        <View class="w-full" style={tabBodyMotion}>
          {renderBrowseContent()}
        </View>
      </View>
    );
  }

  function MusicDetailView() {
    const detailKind = computed(() => activeMusicDetail()?.kind ?? null);
    const isAlbum = computed(() => detailKind() === "album");
    const isArtist = computed(() => detailKind() === "artist");
    const isPlaylist = computed(() => detailKind() === "playlist");

    const detailTracks = computed<MusicTrack[]>(() => {
      const detail = activeMusicDetail();
      if (!detail) return [];
      return detail.kind === "artist" ? detail.topTracks : detail.tracks;
    });
    const hasTracks = computed(() => detailTracks().length > 0);
    const tracksEmpty = computed(() => !hasTracks());

    const coverUrl = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return null;
      if (detail.kind === "album") return coverFor(detail.album.Id, detail.album.ImageTags?.Primary);
      if (detail.kind === "artist") {
        return coverFor(detail.artist.Id, detail.artist.ImageTags?.Primary);
      }
      return coverFor(detail.playlist.Id, detail.playlist.ImageTags?.Primary);
    });

    const title = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return "";
      if (detail.kind === "album") return detail.album.Name;
      if (detail.kind === "artist") return detail.artist.Name;
      return detail.playlist.Name;
    });

    const artistName = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return "";
      if (detail.kind === "album") {
        const ref = detail.album.AlbumArtists?.[0] ?? detail.album.ArtistItems?.[0];
        return ref?.Name ?? albumArtistLine(detail.album);
      }
      return detail.kind === "playlist" ? t("music.playlists") : "";
    });

    const artistId = computed(() => {
      const detail = activeMusicDetail();
      if (!detail || detail.kind !== "album") return undefined;
      return detail.album.AlbumArtists?.[0]?.Id ?? detail.album.AlbumArtistIds?.[0];
    });

    const overview = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return "";
      const item =
        detail.kind === "album"
          ? detail.album
          : detail.kind === "artist"
            ? detail.artist
            : detail.playlist;
      return typeof item.Overview === "string" ? item.Overview.trim() : "";
    });

    const trackCount = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return 0;
      const loaded = detail.kind === "artist" ? detail.topTracks.length : detail.tracks.length;
      if (loaded > 0) return loaded;
      if (detail.kind === "album") return detail.album.ChildCount ?? 0;
      if (detail.kind === "playlist") return detail.playlist.ChildCount ?? 0;
      return detail.artist.SongCount ?? 0;
    });

    const totalMinutes = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return 0;
      const list = detail.kind === "artist" ? detail.topTracks : detail.tracks;
      let seconds = 0;
      for (const track of list) {
        seconds += ticksToSeconds(track.RunTimeTicks);
      }
      return Math.round(seconds / 60);
    });

    const metaPills = computed(
      () => {
        const detail = activeMusicDetail();
        if (!detail) return [] as string[];
        const item =
          detail.kind === "album"
            ? detail.album
            : detail.kind === "artist"
              ? detail.artist
              : detail.playlist;
        const pills: string[] = [];
        const genre = item.Genres?.find((entry) => Boolean(entry && entry.trim()));
        if (genre) pills.push(genre);
        if (typeof item.ProductionYear === "number" && item.ProductionYear > 0) {
          pills.push(String(item.ProductionYear));
        }
        if (detail.kind === "artist") {
          if (typeof detail.artist.AlbumCount === "number" && detail.artist.AlbumCount > 0) {
            pills.push(t("music.albumsCount", { count: detail.artist.AlbumCount }));
          }
          if (typeof detail.artist.SongCount === "number" && detail.artist.SongCount > 0) {
            pills.push(t("music.tracksCount", { count: detail.artist.SongCount }));
          }
          return pills;
        }
        const count = trackCount();
        const minutes = totalMinutes();
        const summary = [
          count > 0 ? t("music.tracksCount", { count }) : "",
          minutes > 0 ? t("library.minutes", { minutes }) : "",
        ]
          .filter(Boolean)
          .join(" · ");
        if (summary) pills.push(summary);
        return pills;
      },
      {
        equals: (previous, next) =>
          previous.length === next.length &&
          previous.every((value, index) => value === next[index]),
      },
    );

    const footerText = computed(() => {
      const detail = activeMusicDetail();
      if (!detail || detail.kind !== "album") return "";
      const parts: string[] = [];
      if (typeof detail.album.ProductionYear === "number" && detail.album.ProductionYear > 0) {
        parts.push(String(detail.album.ProductionYear));
      }
      const count = trackCount();
      if (count > 0) parts.push(t("music.tracksCount", { count }));
      const minutes = totalMinutes();
      if (minutes > 0) parts.push(t("library.minutes", { minutes }));
      return parts.join(" · ");
    });

    const artistAlbums = computed<MusicAlbum[]>(() => {
      const detail = activeMusicDetail();
      return detail && detail.kind === "artist" ? detail.albums : [];
    });

    const albumArtistLabel = computed(() => {
      const detail = activeMusicDetail();
      if (!detail) return undefined;
      if (detail.kind === "album") return albumArtistLine(detail.album);
      if (detail.kind === "artist") return detail.artist.Name;
      return undefined;
    });

    const bodyMode = computed<"error" | "loading" | "artist" | "tracks">(() => {
      if (musicError()) return "error";
      const detail = activeMusicDetail();
      if (!detail) return "tracks";
      const list = detail.kind === "artist" ? detail.topTracks : detail.tracks;
      if (musicLoading() && list.length === 0) return "loading";
      return detail.kind === "artist" ? "artist" : "tracks";
    });

    function playAll() {
      const detail = activeMusicDetail();
      if (!detail) return;
      const serverId = sourceServerId();
      if (detail.kind === "playlist") void playPlaylistAt(detail.tracks, 0, serverId);
      else if (detail.kind === "album") void playAlbumAt(detail.tracks, 0, serverId);
      else if (detail.topTracks.length > 0) void playAlbumAt(detail.topTracks, 0, serverId);
    }

    function shuffleAll() {
      const detail = activeMusicDetail();
      if (!detail) return;
      const list = detail.kind === "artist" ? detail.topTracks : detail.tracks;
      if (list.length === 0) return;
      if (!shuffleEnabled()) toggleShuffle();
      const start = Math.floor(Math.random() * list.length);
      const serverId = sourceServerId();
      if (detail.kind === "playlist") void playPlaylistAt(detail.tracks, start, serverId);
      else void playAlbumAt(list, start, serverId);
    }

    function playTrack(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      const serverId = sourceServerId();
      if (detail.kind === "artist") {
        const index = detail.topTracks.findIndex((item) => item.Id === track.Id);
        void playAlbumAt(detail.topTracks, Math.max(0, index), serverId);
      } else if (detail.kind === "album") {
        const index = detail.tracks.findIndex((item) => item.Id === track.Id);
        void playAlbumAt(detail.tracks, Math.max(0, index), serverId);
      } else {
        const index = detail.tracks.findIndex((item) => item.Id === track.Id);
        void playPlaylistAt(detail.tracks, Math.max(0, index), serverId);
      }
    }

    function removePlaylistTrack(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail || detail.kind !== "playlist") return;
      void removeTrackFromPlaylistAction(detail.playlist.Id, track.PlaylistItemId ?? track.Id);
    }

    return (
      <View class="w-full gap-6">
        <View class="w-full">
          <Button
            style={transition("colors, opacity, transform")}
            icon="chevron-left"
            variant="ghost"
            size="icon-sm"
            accessibilityLabel={t("common.back")}
            onPress={closeMusicDetail}
          />
        </View>

        <View class="w-full flex-row flex-wrap items-end gap-8">
          <View
            class="shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border/40 bg-secondary shadow-2xl"
            style={{
              width: uiLayout.music.screen.detailCoverSize,
              height: uiLayout.music.screen.detailCoverSize,
            }}
          >
            {coverUrl() ? (
              <Image src={coverUrl()!} class="w-full h-full object-cover" />
            ) : (
              <Text class="text-6xl text-muted-foreground">♪</Text>
            )}
          </View>

          <View class="flex-1 min-w-0 justify-end gap-3">
            <View class="gap-1.5">
              <Text class="text-5xl font-bold tracking-tight text-foreground line-clamp-2">
                {title()}
              </Text>
              {artistName() ? (
                artistId() ? (
                  <View class="w-full flex-row">
                    <View
                      class="flex-row items-center gap-1 hover:opacity-80 active:opacity-60"
                      style={transition("opacity")}
                      role="button"
                      focusable
                      accessibilityLabel={artistName()}
                      onPress={() =>
                        void openArtistDetail(
                          { Id: artistId()!, Name: artistName(), Type: "MusicArtist" },
                          sourceServerId(),
                        )
                      }
                    >
                      <Text class="text-base font-semibold text-foreground/90 line-clamp-1">
                        {artistName()}
                      </Text>
                    </View>
                  </View>
                ) : (
                  <Text class="text-base font-semibold text-foreground/90 line-clamp-1">
                    {artistName()}
                  </Text>
                )
              ) : null}
            </View>

            {metaPills().length > 0 ? (
              <View class="flex-row flex-wrap items-center gap-2">
                <Each of={metaPills()} key={(pill) => pill}>
                  {(pill) => <Text class={META_PILL_CLASS}>{pill()}</Text>}
                </Each>
              </View>
            ) : null}

            {overview() ? (
              <Text class="text-xs text-foreground/65 leading-relaxed line-clamp-2">
                {overview()}
              </Text>
            ) : null}

            <View class="flex-row flex-wrap items-center gap-2 pt-1">
              <Button
                class="px-6"
                style={transition("colors, opacity, transform")}
                label={t("music.play")}
                icon={musicIcons.play}
                variant="default"
                disabled={!hasTracks()}
                onPress={playAll}
              />
              <Button
                class="px-5"
                style={transition("colors, opacity, transform")}
                label={t("music.shuffle")}
                icon={musicIcons.shuffle}
                variant="secondary"
                disabled={!hasTracks()}
                onPress={shuffleAll}
              />
              {!isPlaylistReadOnly() ? (
                <Button
                  class="ml-auto"
                  style={transition("colors, opacity, transform")}
                  icon="plus"
                  variant="ghost"
                  size="icon-sm"
                  accessibilityLabel={t("music.addToPlaylist")}
                  disabled={!hasTracks()}
                  onPress={() => openAddTracksToPlaylist(detailTracks())}
                />
              ) : null}
            </View>
          </View>
        </View>

        {bodyMode() === "error" ? (
          renderErrorState(retryDetail)
        ) : bodyMode() === "loading" ? (
          renderLoadingState()
        ) : bodyMode() === "artist" ? (
          <View class="w-full gap-6">
            {artistAlbums().length > 0 ? (
              <View class="w-full gap-3">
                <Text class="text-base font-semibold text-foreground">{t("music.albums")}</Text>
                {renderAlbumGrid(artistAlbums())}
              </View>
            ) : null}
            <View class="w-full gap-3">
              <Text class="text-base font-semibold text-foreground">{t("music.tracks")}</Text>
              {tracksEmpty() ? (
                <View class="items-center justify-center py-10">
                  <Text class="text-sm text-muted-foreground">{t("music.noTracks")}</Text>
                </View>
              ) : (
                <MusicTrackList
                  tracks={detailTracks()}
                  albumArtist={albumArtistLabel()}
                  currentTrackId={currentTrack()?.itemId}
                  onPlay={playTrack}
                  onToggleFavorite={(track) => void toggleTrackFavorite(track, sourceServerId())}
                  onPlayNext={(track) => {
                    playNextTrack(track, sourceServerId());
                  }}
                  onAppendToQueue={(track) => {
                    appendTrackToQueue(track, sourceServerId());
                  }}
                  onAddToPlaylist={isPlaylistReadOnly() ? undefined : openAddToPlaylist}
                />
              )}
            </View>
          </View>
        ) : (
          <View class="w-full gap-2">
            <MusicTrackList
              tracks={detailTracks()}
              albumArtist={albumArtistLabel()}
              currentTrackId={currentTrack()?.itemId}
              onPlay={playTrack}
              onToggleFavorite={(track) => void toggleTrackFavorite(track, sourceServerId())}
              onPlayNext={(track) => {
                playNextTrack(track, sourceServerId());
              }}
              onAppendToQueue={(track) => {
                appendTrackToQueue(track, sourceServerId());
              }}
              onAddToPlaylist={isPlaylistReadOnly() ? undefined : openAddToPlaylist}
              onRemoveFromPlaylist={isPlaylist() && !isPlaylistReadOnly() ? removePlaylistTrack : undefined}
            />
            {isAlbum() && footerText() ? (
              <View class="gap-0.5 pt-4">
                <Text class="text-xs text-muted-foreground/70 tabular-nums">{footerText()}</Text>
              </View>
            ) : null}
          </View>
        )}
      </View>
    );
  }

  return (
    <View class="flex-1 bg-background" style={{ flex: 1 }}>
      <Scroll
        class="flex-1"
        smoothWheel
        contentClass="pt-24"
        contentStyle={{
          paddingHorizontal: uiLayout.music.screen.gutter,
          paddingBottom: currentTrack()
            ? uiLayout.music.screen.dockClearance
            : uiLayout.music.screen.contentBottom,
        }}
      >
        <View class="w-full" style={detailMotion}>
          {isDetailOpen() ? <MusicDetailView /> : renderBrowse()}
        </View>
      </Scroll>
      <MusicPlaylistDialog
        open={playlistDialogOpen()}
        playlists={playlists()}
        creating={playlistDialogCreating()}
        error={playlistDialogError()}
        onSelectPlaylist={(playlistId) => void handleSelectPlaylist(playlistId)}
        onCreatePlaylist={handleCreatePlaylist}
        onClose={closePlaylistDialog}
      />
    </View>
  );
}
