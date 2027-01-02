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
  albums,
  appendTrackToQueue,
  artists,
  closeMusicDetail,
  closeMusicPlaylistPicker,
  currentTrack,
  failedMusicDiscoverySources,
  favoriteTracks,
  loadAllMusicBrowseTracks,
  loadMoreMusicBrowse,
  musicBrowseError,
  musicBrowseHasMore,
  musicBrowseLoadingMore,
  musicBrowseMoreError,
  musicBrowseSnapshot,
  musicDetailError,
  musicDiscoveryLoading,
  musicFilteredPlaylists,
  musicFilterQuery,
  musicImageUrl,
  musicLoading,
  musicPlaylistPicker,
  musicServerForSource,
  musicServers,
  musicSortBy,
  musicSubTab,
  musicViews,
  openAlbumDetail,
  openArtistDetail,
  openMusicPlaylistPicker,
  openPlaylistDetail,
  playAlbumAt,
  playNextTrack,
  playPlaylistAt,
  playSingleTrack,
  playlistReadOnlyByServer,
  refreshMusicBrowse,
  refreshMusicDiscovery,
  removeTrackFromPlaylistAction,
  retryMusicDiscoveryForSource,
  retryMusicPlaylistPicker,
  selectMusicServer,
  selectMusicView,
  selectedMusicServer,
  selectedMusicServerId,
  selectedMusicViewId,
  setMusicFilterQuery,
  setMusicSortBy,
  setMusicSubTab,
  shuffleEnabled,
  submitAddToMusicPlaylist,
  submitCreateMusicPlaylist,
  toggleShuffle,
  toggleTrackFavorite,
  tracks,
  type ActiveMusicDetail,
  type MusicError,
  type MusicSourceRef,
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

  function browseSourceRef(): MusicSourceRef | null {
    const snapshot = musicBrowseSnapshot();
    const entry = selectedMusicServer();
    if (!snapshot || !entry) return null;
    if (
      snapshot.sourceId !== entry.id ||
      snapshot.userId !== entry.userId ||
      snapshot.viewId !== selectedMusicViewId() ||
      snapshot.tab !== musicSubTab() ||
      snapshot.sortBy !== musicSortBy() ||
      snapshot.searchTerm !== musicFilterQuery().trim()
    ) {
      return null;
    }
    return {
      sourceId: snapshot.sourceId,
      userId: snapshot.userId,
      accountGeneration: snapshot.accountGeneration,
    };
  }

  function detailSourceRef(detail: ActiveMusicDetail): MusicSourceRef {
    return {
      sourceId: detail.sourceId,
      userId: detail.userId,
      accountGeneration: detail.accountGeneration,
    };
  }

  function isPlaylistReadOnly(sourceId?: string): boolean {
    const id = sourceId ?? selectedMusicServer()?.id ?? selectedMusicServerId();
    return id ? playlistReadOnlyByServer()[id] === true : false;
  }

  function coverFor(
    itemId: string | undefined,
    tag: string | undefined,
    sourceId?: string,
  ): string | null {
    const server = sourceId
      ? musicServerForSource(sourceId)?.server ?? selectedMusicServer()?.server
      : selectedMusicServer()?.server;
    return musicImageUrl(itemId, tag, server);
  }

  function errorMessage(error: MusicError): string {
    return t(error.key, error.params as never);
  }

  function serverTriggerLabel(): string {
    const entry = selectedMusicServer();
    if (!entry) return t("music.library");
    const view = entry.views.find((candidate) => candidate.Id === selectedMusicViewId());
    if (entry.views.length > 1 && view) return `${entry.name} · ${view.Name}`;
    return entry.name;
  }

  function openAddToPlaylist(track: MusicTrack, sourceRef: MusicSourceRef | null) {
    if (!sourceRef) return;
    void openMusicPlaylistPicker(sourceRef, track);
  }

  function openAddTracksToPlaylist(list: MusicTrack[], sourceRef: MusicSourceRef | null) {
    if (!sourceRef || list.length === 0) return;
    void openMusicPlaylistPicker(sourceRef, list);
  }

  function openNewPlaylist() {
    const sourceRef = browseSourceRef();
    if (!sourceRef) return;
    void openMusicPlaylistPicker(sourceRef, []);
  }

  function retryBrowse() {
    if (musicServers().length > 0) void refreshMusicBrowse();
    else void refreshMusicDiscovery();
  }

  function retryDetail() {
    const detail = activeMusicDetail();
    if (!detail) return;
    const ref = detailSourceRef(detail);
    if (detail.kind === "album") void openAlbumDetail(detail.album, ref.sourceId, ref.userId);
    else if (detail.kind === "artist") {
      void openArtistDetail(detail.artist, ref.sourceId, ref.userId);
    } else {
      void openPlaylistDetail(detail.playlist, ref.sourceId, ref.userId);
    }
  }

  function canShuffleBrowse(): boolean {
    const snapshot = musicBrowseSnapshot();
    if (!snapshot || !browseSourceRef()) return false;
    if (snapshot.tab === "tracks") return tracks().length > 0;
    if (snapshot.tab === "favorites") return favoriteTracks().length > 0;
    return false;
  }

  async function handleShuffleAll() {
    const sourceRef = browseSourceRef();
    if (!sourceRef) return;
    const list = await loadAllMusicBrowseTracks();
    if (list.length === 0) return;
    if (!shuffleEnabled()) toggleShuffle();
    const start = Math.floor(Math.random() * list.length);
    void playPlaylistAt(list, start, sourceRef.sourceId, sourceRef.userId);
  }

  function renderAlbumGrid(list: MusicAlbum[], sourceRef: MusicSourceRef | null) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(album) => album.Id}>
          {(album) => {
            const cover = () =>
              coverFor(album().Id, album().ImageTags?.Primary, sourceRef?.sourceId);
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
                onPress={() => {
                  if (sourceRef) {
                    void openAlbumDetail(album(), sourceRef.sourceId, sourceRef.userId);
                  }
                }}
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

  function renderArtistGrid(list: MusicArtist[], sourceRef: MusicSourceRef | null) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(artist) => artist.Id}>
          {(artist) => {
            const cover = () =>
              coverFor(artist().Id, artist().ImageTags?.Primary, sourceRef?.sourceId);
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
                onPress={() => {
                  if (sourceRef) {
                    void openArtistDetail(artist(), sourceRef.sourceId, sourceRef.userId);
                  }
                }}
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

  function renderPlaylistGrid(list: MusicPlaylist[], sourceRef: MusicSourceRef | null) {
    return (
      <View class="w-full flex-row flex-wrap" style={{ gap: uiLayout.music.screen.gridGap }}>
        <Each of={list} key={(playlist) => playlist.Id}>
          {(playlist) => {
            const cover = () =>
              coverFor(playlist().Id, playlist().ImageTags?.Primary, sourceRef?.sourceId);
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
                onPress={() => {
                  if (sourceRef) {
                    void openPlaylistDetail(playlist(), sourceRef.sourceId, sourceRef.userId);
                  }
                }}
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
    sourceRef: MusicSourceRef | null,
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
        onToggleFavorite={(track) => {
          if (sourceRef) void toggleTrackFavorite(track, sourceRef.sourceId, sourceRef.userId);
        }}
        onPlayNext={(track) => {
          if (sourceRef) playNextTrack(track, sourceRef.sourceId, sourceRef.userId);
        }}
        onAppendToQueue={(track) => {
          if (sourceRef) appendTrackToQueue(track, sourceRef.sourceId, sourceRef.userId);
        }}
        onAddToPlaylist={
          sourceRef && !isPlaylistReadOnly(sourceRef.sourceId)
            ? (track) => openAddToPlaylist(track, sourceRef)
            : undefined
        }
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

  function renderErrorState(error: MusicError, onRetry: () => void) {
    return (
      <View class="w-full items-center justify-center gap-3 py-16">
        <Text class="text-sm text-destructive text-center">{errorMessage(error)}</Text>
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
    if (musicServers().length === 0 && failedMusicDiscoverySources().length > 0) {
      return renderErrorState({ key: "music.discoveryFailed" }, () => {
        void refreshMusicDiscovery();
      });
    }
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
    const browseError = musicBrowseError();
    if (browseError) return renderErrorState(browseError, retryBrowse);
    const tab = musicSubTab();
    const listEmpty =
      tab === "albums"
        ? albums().length === 0
        : tab === "artists"
          ? artists().length === 0
          : tab === "tracks"
            ? tracks().length === 0
            : tab === "playlists"
              ? musicFilteredPlaylists().length === 0
              : favoriteTracks().length === 0;
    if ((musicLoading() || musicDiscoveryLoading()) && listEmpty) return renderLoadingState();
    if (listEmpty) return renderEmptyState();

    const sourceRef = browseSourceRef();
    if (tab === "albums") return renderAlbumGrid(albums(), sourceRef);
    if (tab === "artists") return renderArtistGrid(artists(), sourceRef);
    if (tab === "playlists") return renderPlaylistGrid(musicFilteredPlaylists(), sourceRef);
    if (tab === "tracks") {
      return renderTrackList(tracks(), sourceRef, (track) => {
        if (sourceRef) void playSingleTrack(track, sourceRef.sourceId, sourceRef.userId);
      });
    }
    return renderTrackList(favoriteTracks(), sourceRef, (track) => {
      if (sourceRef) void playSingleTrack(track, sourceRef.sourceId, sourceRef.userId);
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
            {musicSubTab() === "playlists" &&
            browseSourceRef() &&
            !isPlaylistReadOnly(browseSourceRef()?.sourceId) ? (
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
              disabled={!canShuffleBrowse()}
              onPress={() => void handleShuffleAll()}
            />
          </View>
        </View>
        {failedMusicDiscoverySources().length > 0 && musicServers().length > 0 ? (
          <View class="w-full flex-row flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2">
            <Text class="text-xs text-destructive">
              {t("music.partialDiscoveryFailed")}
            </Text>
            <Each of={failedMusicDiscoverySources()} key={(source) => source.sourceId}>
              {(source) => (
                <Button
                  style={transition()}
                  label={`${source().name} · ${t("music.retry")}`}
                  variant="outline"
                  size="sm"
                  onPress={() => void retryMusicDiscoveryForSource(source().sourceId)}
                />
              )}
            </Each>
          </View>
        ) : null}
        <Separator />
        <View class="w-full" style={tabBodyMotion}>
          {renderBrowseContent()}
        </View>
        {musicBrowseSnapshot() ? (
          <View class="w-full items-center gap-2">
            {musicBrowseMoreError() ? (
              <Text class="text-xs text-destructive">
                {errorMessage(musicBrowseMoreError()!)}
              </Text>
            ) : null}
            {musicBrowseHasMore() || musicBrowseLoadingMore() ? (
              <Button
                style={transition()}
                label={musicBrowseLoadingMore() ? t("music.loading") : t("music.loadMore")}
                variant="outline"
                size="sm"
                disabled={musicBrowseLoadingMore()}
                onPress={() => void loadMoreMusicBrowse()}
              />
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  function MusicDetailView() {
    const detailKind = computed(() => activeMusicDetail()?.kind ?? null);
    const isAlbum = computed(() => detailKind() === "album");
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
      if (detail.kind === "album") {
        return coverFor(detail.album.Id, detail.album.ImageTags?.Primary, detail.sourceId);
      }
      if (detail.kind === "artist") {
        return coverFor(detail.artist.Id, detail.artist.ImageTags?.Primary, detail.sourceId);
      }
      return coverFor(
        detail.playlist.Id,
        detail.playlist.ImageTags?.Primary,
        detail.sourceId,
      );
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
      if (musicDetailError()) return "error";
      const detail = activeMusicDetail();
      if (!detail) return "tracks";
      const list = detail.kind === "artist" ? detail.topTracks : detail.tracks;
      if (musicLoading() && list.length === 0) return "loading";
      return detail.kind === "artist" ? "artist" : "tracks";
    });

    function playAll() {
      const detail = activeMusicDetail();
      if (!detail) return;
      if (detail.kind === "playlist") {
        void playPlaylistAt(detail.tracks, 0, detail.sourceId, detail.userId);
      } else if (detail.kind === "album") {
        void playAlbumAt(detail.tracks, 0, detail.sourceId, detail.userId);
      } else if (detail.topTracks.length > 0) {
        void playAlbumAt(detail.topTracks, 0, detail.sourceId, detail.userId);
      }
    }

    function shuffleAll() {
      const detail = activeMusicDetail();
      if (!detail) return;
      const list = detail.kind === "artist" ? detail.topTracks : detail.tracks;
      if (list.length === 0) return;
      if (!shuffleEnabled()) toggleShuffle();
      const start = Math.floor(Math.random() * list.length);
      if (detail.kind === "playlist") {
        void playPlaylistAt(detail.tracks, start, detail.sourceId, detail.userId);
      } else {
        void playAlbumAt(list, start, detail.sourceId, detail.userId);
      }
    }

    function playTrack(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      if (detail.kind === "artist") {
        const index = detail.topTracks.findIndex((item) => item.Id === track.Id);
        void playAlbumAt(detail.topTracks, Math.max(0, index), detail.sourceId, detail.userId);
      } else if (detail.kind === "album") {
        const index = detail.tracks.findIndex((item) => item.Id === track.Id);
        void playAlbumAt(detail.tracks, Math.max(0, index), detail.sourceId, detail.userId);
      } else {
        const index = detail.tracks.findIndex((item) => item.Id === track.Id);
        void playPlaylistAt(detail.tracks, Math.max(0, index), detail.sourceId, detail.userId);
      }
    }

    function removePlaylistTrack(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail || detail.kind !== "playlist") return;
      void removeTrackFromPlaylistAction(
        detail.playlist.Id,
        track.PlaylistItemId ?? track.Id,
        detail.sourceId,
        detail.userId,
      );
    }

    function addDetailTracksToPlaylist(list: MusicTrack[]) {
      const detail = activeMusicDetail();
      if (!detail) return;
      openAddTracksToPlaylist(list, detailSourceRef(detail));
    }

    function toggleDetailFavorite(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      void toggleTrackFavorite(track, detail.sourceId, detail.userId);
    }

    function queueNextFromDetail(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      playNextTrack(track, detail.sourceId, detail.userId);
    }

    function appendFromDetail(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      appendTrackToQueue(track, detail.sourceId, detail.userId);
    }

    function addTrackFromDetailToPlaylist(track: MusicTrack) {
      const detail = activeMusicDetail();
      if (!detail) return;
      openAddToPlaylist(track, detailSourceRef(detail));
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
                      onPress={() => {
                        const detail = activeMusicDetail();
                        if (!detail) return;
                        void openArtistDetail(
                          { Id: artistId()!, Name: artistName(), Type: "MusicArtist" },
                          detail.sourceId,
                          detail.userId,
                        );
                      }}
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
              {!isPlaylistReadOnly(activeMusicDetail()?.sourceId) ? (
                <Button
                  class="ml-auto"
                  style={transition("colors, opacity, transform")}
                  icon="plus"
                  variant="ghost"
                  size="icon-sm"
                  accessibilityLabel={t("music.addToPlaylist")}
                  disabled={!hasTracks()}
                  onPress={() => addDetailTracksToPlaylist(detailTracks())}
                />
              ) : null}
            </View>
          </View>
        </View>

        {bodyMode() === "error" ? (
          renderErrorState(musicDetailError()!, retryDetail)
        ) : bodyMode() === "loading" ? (
          renderLoadingState()
        ) : bodyMode() === "artist" ? (
          <View class="w-full gap-6">
            {artistAlbums().length > 0 ? (
              <View class="w-full gap-3">
                <Text class="text-base font-semibold text-foreground">{t("music.albums")}</Text>
                {renderAlbumGrid(
                  artistAlbums(),
                  activeMusicDetail() ? detailSourceRef(activeMusicDetail()!) : null,
                )}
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
                  onToggleFavorite={toggleDetailFavorite}
                  onPlayNext={queueNextFromDetail}
                  onAppendToQueue={appendFromDetail}
                  onAddToPlaylist={
                    isPlaylistReadOnly(activeMusicDetail()?.sourceId)
                      ? undefined
                      : addTrackFromDetailToPlaylist
                  }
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
              onToggleFavorite={toggleDetailFavorite}
              onPlayNext={queueNextFromDetail}
              onAppendToQueue={appendFromDetail}
              onAddToPlaylist={
                isPlaylistReadOnly(activeMusicDetail()?.sourceId)
                  ? undefined
                  : addTrackFromDetailToPlaylist
              }
              onRemoveFromPlaylist={
                isPlaylist() && !isPlaylistReadOnly(activeMusicDetail()?.sourceId)
                  ? removePlaylistTrack
                  : undefined
              }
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
        open={musicPlaylistPicker().open}
        playlists={musicPlaylistPicker().playlists}
        loading={musicPlaylistPicker().loading}
        creating={musicPlaylistPicker().submitting}
        error={
          musicPlaylistPicker().error
            ? errorMessage(musicPlaylistPicker().error!)
            : null
        }
        onRetry={() => void retryMusicPlaylistPicker()}
        onSelectPlaylist={(playlistId) => void submitAddToMusicPlaylist(playlistId)}
        onCreatePlaylist={(name) => void submitCreateMusicPlaylist(name)}
        onClose={closeMusicPlaylistPicker}
      />
    </View>
  );
}
