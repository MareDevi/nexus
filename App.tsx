import { watchWindowsUpdates } from "./src/features/settings/WindowsUpdate";
import {
  activeLibraryViews,
  hasAnyVideoLibrary,
  isMusicLibraryView,
  registerSourceTeardown,
} from "./src/lib/emby/store";
import { installDeletedSourceCleanup } from "./src/features/servers/sourceDeletionCleanup";

import { Diagnostics } from "nexus-native";
import { record } from "./src/lib/diagnostics";
import { installGlobalErrorCapture } from "./src/lib/logger";
import { installGlobalFetchLogging } from "./src/lib/http";
import { batch, computed, createAnimatedValue, effect, keymap, mount, signal, untracked, View } from "nsh";
import { Application, isAvailable as desktopAvailable, Window, type WindowRef } from "nsh/desktop";
import { Toaster, toast } from "nsh-shadcn";
import type { PosterOrigin, PosterPair, PosterRoute } from "./src/components/media/PosterTile";
import { resolvePosterRestore } from "./src/components/media/posterMotion";
import { FloatingNav, type TopRoute } from "./src/components/FloatingNav";
import { DetailScreen } from "./src/features/detail/DetailScreen";
import { HomeScreen } from "./src/features/home/HomeScreen";
import { LibraryScreen } from "./src/features/library/LibraryScreen";
import { SearchScreen } from "./src/features/search/SearchScreen";
import { MusicMiniDock } from "./src/features/music/MusicMiniDock";
import { MusicPlaylistDialog } from "./src/features/music/MusicPlaylistDialog";
import { MusicScreen } from "./src/features/music/MusicScreen";
import { NowPlayingOverlay } from "./src/features/music/NowPlayingOverlay";
import {
  audioQualityLabel,
  closeMusicPlaylistPicker,
  currentLyrics,
  currentMusicCoverUrl,
  currentTrack,
  cycleRepeatMode,
  durationSeconds,
  hasAnyMusicLibrary,
  jumpToQueueEntry,
  localizeMusicError,
  lyricsLoading,
  musicFocusOwner,
  musicPlaylistPicker,
  musicServerForSource,
  nowPlayingOpen,
  openMusicPlaylistPicker,
  playbackError,
  playbackStatus,
  playlistReadOnlyByServer,
  positionSeconds,
  queueEntries,
  refreshMusicBrowse,
  refreshMusicDiscoveryAndSync,
  removeQueueEntry,
  repeatMode,
  retryMusicPlaylistPicker,
  seekMusic,
  selectedMusicServer,
  selectedMusicServerId,
  setMusicVolume,
  shuffleEnabled,
  skipNext,
  skipPrevious,
  stopMusicSession,
  submitAddToMusicPlaylist,
  submitCreateMusicPlaylist,
  togglePlayPause,
  toggleShuffle,
  volume,
} from "./src/features/music/store";
import {
  browsePosition,
  detailItem,
  detailSource,
  loadFavoritesFeed,
  loadHomeFeed,
  loadLibraryFeed,
  loadMediaDetail,
  resetMediaCaches,
  resolveDirectPlayTarget,
  selectedSmartCategory,
  setDetailMergedSources,
} from "./src/features/media/store";
import { PlayIntentGate } from "./src/features/media/playIntent";
import { getAccountGeneration, isSourceSessionAlive } from "./src/lib/emby/sourceSession";
import { PlayerScreen } from "./src/features/player/PlayerScreen";
import { hydrateDanmakuPreferences } from "./src/features/player/danmaku/store";
import { playbackSeparateWindow, shaderShortcutRecording } from "./src/features/player/preferences";
import { startPlaybackSession, stopPlaybackSession } from "./src/features/player/store";
import {
  buildMusicSystemMediaSnapshot,
  sharedSystemMedia,
  type SystemMediaHandlers,
} from "./src/features/player/systemMedia";
import { AddServerDialog } from "./src/features/servers/AddServerDialog";
import { ConnectScreen } from "./src/features/servers/ConnectScreen";
import { SettingsPage } from "./src/features/settings/SettingsPage";
import type { EmbyMediaItem } from "./src/lib/emby/media";
import type { EmbyServerConfig, MediaServerKind } from "./src/lib/emby/types";
import type { PlaybackSelection } from "./src/lib/emby/playback";
import type { MergedWorkSource, SourceIdentity } from "./src/sources/catalog";
import { activeServer, bootstrapAppState } from "./src/lib/config";
import { effectiveBrowseScope } from "./src/features/media/browseScope";

installGlobalErrorCapture();
installGlobalFetchLogging();
record("app.start", 0);
Application.on("quit", async () => {
  void stopMusicSession();
  await Diagnostics.query('{"quit":true}').catch(() => undefined);
});
bootstrapAppState();
hydrateDanmakuPreferences();
if (activeServer()) {
  void loadHomeFeed();
  void refreshMusicDiscoveryAndSync(
    effectiveBrowseScope().mode !== "all" ? activeServer()?.id ?? null : null,
  );
}

type AppScreen = "connect" | "shell" | "search" | "detail" | "player" | "settings";

interface PlaybackRefreshSnapshot {
  detailId: string | null;
  detailSource: SourceIdentity | null;
  detailGeneration: number;
}

function App() {
  watchWindowsUpdates();
  const screen = signal<AppScreen>(activeServer() ? "shell" : "connect");
  const returnScreen = signal<Exclude<AppScreen, "player">>("shell");
  const detailBackScreen = signal<"shell" | "search">("shell");
  const searchBackScreen = signal<"shell" | "detail">("shell");
  const settingsBackScreen = signal<Exclude<AppScreen, "player" | "settings">>("shell");
  const route = signal<TopRoute>("home");
  const activeServerHasMusic = computed(() =>
    activeLibraryViews().some((view) => isMusicLibraryView(view)),
  );
  const showMusicTab = computed(() =>
    effectiveBrowseScope().mode === "all"
      ? hasAnyMusicLibrary()
      : activeServerHasMusic(),
  );
  const pureMusicOnly = computed(
    () =>
      effectiveBrowseScope().mode !== "all" &&
      activeServerHasMusic() &&
      activeLibraryViews().length > 0 &&
      !hasAnyVideoLibrary(),
  );
  const nowPlayingTab = signal<"lyrics" | "queue">("lyrics");

  const showMiniDock = computed(
    () => screen() !== "player" && screen() !== "connect" && Boolean(currentTrack()),
  );
  const showNowPlaying = computed(() => showMiniDock() && nowPlayingOpen());

  function openSettingsScreen() {
    const current = screen();
    if (current === "settings") {
      screen.set(settingsBackScreen());
      return;
    }
    if (current !== "player") {
      settingsBackScreen.set(current);
    }
    screen.set("settings");
  }

  function closeSettingsScreen() {
    screen.set(settingsBackScreen());
  }

  function openSearchScreen() {
    const current = screen();
    if (current === "detail" || current === "shell") {
      searchBackScreen.set(current);
    }
    screen.set("search");
  }
  const addServerOpen = signal<boolean>(false);
  const editingServer = signal<EmbyServerConfig | null>(null);
  const serverPrefill = signal<{ url?: string; name?: string; kind?: MediaServerKind } | null>(null);
  const homeScrolled = signal<boolean>(false);
  const detailScrolled = signal<boolean>(false);
  const homeScrollY = createAnimatedValue(0);
  const detailScrollY = createAnimatedValue(0);
  const libraryScrollY = createAnimatedValue(0);

  function openAddServerDialog(prefill?: { url?: string; name?: string; kind?: MediaServerKind }) {
    editingServer.set(null);
    serverPrefill.set(prefill ?? null);
    addServerOpen.set(true);
  }

  function openEditServerDialog(server: EmbyServerConfig) {
    serverPrefill.set(null);
    editingServer.set(server);
    addServerOpen.set(true);
  }

  function handleServerActivated() {
    playIntent.invalidate();
    returning = undefined;
    homeScrolled.set(false);
    detailScrolled.set(false);
    homeScrollY.set(0);
    detailScrollY.set(0);
    libraryScrollY.set(0);
    route.set("home");
    screen.set("shell");
    void loadHomeFeed(true);
    void refreshMusicDiscoveryAndSync(
      effectiveBrowseScope().mode !== "all" ? activeServer()?.id ?? null : null,
    );
  }

  effect(() => {
    const unbindSearchCmd = keymap.bind("cmd+k", () => {
      if (shaderShortcutRecording() || addServerOpen() || screen() === "player" || screen() === "connect") return;
      openSearchScreen();
    }, { when: "always", overFocused: true });
    const unbindSearchCtrl = keymap.bind("ctrl+k", () => {
      if (shaderShortcutRecording() || addServerOpen() || screen() === "player" || screen() === "connect") return;
      openSearchScreen();
    }, { when: "always", overFocused: true });
    const unbindSettingsCmd = keymap.bind("cmd+,", () => {
      if (shaderShortcutRecording() || addServerOpen() || screen() === "player") return;
      openSettingsScreen();
    }, { when: "always", overFocused: true });
    const unbindSettingsCtrl = keymap.bind("ctrl+,", () => {
      if (shaderShortcutRecording() || addServerOpen() || screen() === "player") return;
      openSettingsScreen();
    }, { when: "always", overFocused: true });
    const unbindEsc = keymap.bind("escape", () => {
      if (screen() === "player") return;
      if (addServerOpen()) return;
      if (showNowPlaying()) {
        nowPlayingOpen.set(false);
        return;
      }
      if (screen() === "settings") {
        if (shaderShortcutRecording()) return;
        closeSettingsScreen();
        return;
      }
      if (screen() === "search") {
        playIntent.invalidate();
        screen.set(searchBackScreen());
        return;
      }
      if (screen() === "detail") {
        playIntent.invalidate();
        returning = origin;
        origin = undefined;
        detailScrolled.set(false);
        detailScrollY.set(0);
        screen.set(detailBackScreen());
      }
    }, { when: "always" });
    return () => {
      unbindSearchCmd();
      unbindSearchCtrl();
      unbindSettingsCmd();
      unbindSettingsCtrl();
      unbindEsc();
    };
  });

  effect(() => {
    if (!pureMusicOnly() || screen() !== "shell" || route() === "music") return;
    route.set("music");
    libraryScrollY.set(0);
    untracked(() => {
      void refreshMusicBrowse();
    });
  });

  effect(() => {
    if (!showMusicTab() && route() === "music") {
      route.set("home");
    }
  });

  const detailPoster = signal<PosterPair>();
  let origin: PosterOrigin | undefined;
  let returning: PosterOrigin | undefined;
  let detailEntry: "open" | "replace" | "resume" = "open";
  const posterSession = signal(0);
  const playIntent = new PlayIntentGate();
  let playbackRefreshSeq = 0;

  let detachedPlayer: WindowRef | null = null;
  effect(() => Window.get("main")?.on("close", () => {
    if (!detachedPlayer) return;
    closeDetachedPlayer();
    void stopPlaybackSession();
  }));

  function resetSourceUiState() {
    playIntent.invalidate();
    playbackRefreshSeq++;
    posterSession.update(session => session + 1);
    detailPoster.set(undefined);
    origin = undefined;
    returning = undefined;
    closeDetachedPlayer();
    resetMediaCaches();
  }

  registerSourceTeardown(() => {
    resetSourceUiState();
    void stopPlaybackSession();
    void stopMusicSession();
  });

  installDeletedSourceCleanup({
    onActiveRemoved: () => {
      resetSourceUiState();
      screen.set("connect");
    },
  });

  function restorePoster(posterRoute: PosterRoute, section: string, itemId: string) {
    const hasScroll = posterRoute === "home"
      ? Boolean(browsePosition.home || browsePosition.shelves.get(section))
      : Boolean(browsePosition[posterRoute]);
    const target = resolvePosterRestore(returning, posterRoute, section, itemId, hasScroll);
    if (!target) return;
    returning = undefined;
    return target;
  }

  function openMediaDetail(
    itemId: string,
    section?: string,
    poster?: PosterPair,
    posterRoute?: PosterRoute,
    targetSource?: SourceIdentity,
    mergedSources?: MergedWorkSource[],
  ) {
    playbackRefreshSeq++;
    detailEntry = screen() === "detail" ? "replace" : "open";
    if (detailEntry === "open") {
      detailBackScreen.set(screen() === "search" ? "search" : "shell");
      const currentRoute = posterRoute ?? (route() === "library" || route() === "favorites" ? route() as PosterRoute : "home");
      origin = section ? { route: currentRoute, section, itemId, poster } : undefined;
    }
    returning = undefined;
    batch(() => {
      detailScrolled.set(false);
      detailScrollY.set(0);
      detailPoster.set(detailEntry === "open" ? poster : undefined);
      setDetailMergedSources(mergedSources ?? []);
      void loadMediaDetail(itemId, false, targetSource);
      screen.set("detail");
    });
  }

  function handlePlayById(itemId: string, targetSource?: SourceIdentity) {
    const intent = playIntent.next();
    const sourceAccount = targetSource;
    const accountGeneration = sourceAccount
      ? getAccountGeneration(sourceAccount.sourceId, sourceAccount.userId)
      : activeServer()
        ? getAccountGeneration(activeServer()!.id, activeServer()!.userId)
        : 0;
    const isIntentCurrent = () =>
      playIntent.isCurrent(intent) &&
      (!sourceAccount || isSourceSessionAlive(sourceAccount, accountGeneration));
    void resolveDirectPlayTarget(itemId, targetSource).then((result) => {
      if (!isIntentCurrent()) return;
      if (result.kind === "play" && result.item) {
        handlePlayRequest(
          result.item,
          result.targetSource ? { targetSource: result.targetSource } : undefined,
        );
        return;
      }
      if (result.kind === "open-detail") {
        openMediaDetail(
          result.itemId,
          undefined,
          undefined,
          undefined,
          result.targetSource,
        );
        return;
      }
      if (result.message) toast(result.message);
    });
  }

  function handleNavigate(next: TopRoute) {
    playIntent.invalidate();
    playbackRefreshSeq++;
    returning = undefined;
    if (next === "settings") {
      openSettingsScreen();
      return;
    }
    route.set(next);
    screen.set("shell");
    if (next === "library" || next === "favorites") libraryScrollY.set(0);
    if (next === "home") void loadHomeFeed();
    if (next === "library") void loadLibraryFeed();
    if (next === "favorites") void loadFavoritesFeed();
    if (next === "music") {
      void (hasAnyMusicLibrary()
        ? refreshMusicBrowse()
        : refreshMusicDiscoveryAndSync(
            effectiveBrowseScope().mode !== "all" ? activeServer()?.id ?? null : null,
          ));
    }
  }

  function closeDetachedPlayer() {
    const win = detachedPlayer;
    detachedPlayer = null;
    win?.close();
  }

  function openDetachedPlayer() {
    if (detachedPlayer) {
      detachedPlayer.focus();
      return;
    }
    const win = Window.open(() => (
      <View class="flex-1 text-foreground font-sans">
        <Toaster />
        <PlayerScreen onExit={() => win.close()} />
      </View>
    ), { id: "player", title: "Nexus", restoreBounds: true, closeOnEscape: false });
    detachedPlayer = win;
    win.on("close", () => {
      if (detachedPlayer !== win) return;
      detachedPlayer = null;
      const back = screen();
      const snapshot = capturePlaybackRefresh(back);
      scheduleRefreshAfterPlayback(back, snapshot);
    });
  }

  function handlePlayRequest(
    item: EmbyMediaItem,
    selection?: PlaybackSelection,
  ) {
    playbackRefreshSeq++;
    const current = screen();
    if (current !== "player" && desktopAvailable && (detachedPlayer || playbackSeparateWindow())) {
      openDetachedPlayer();
      void startPlaybackSession(item, selection);
      return;
    }
    if (current !== "player") {
      returnScreen.set(current);
    }
    detailPoster.set(undefined);
    screen.set("player");
    void startPlaybackSession(item, selection);
  }

  function capturePlaybackRefresh(back: AppScreen): PlaybackRefreshSnapshot {
    const src = back === "detail" ? detailSource() : null;
    return {
      detailId: back === "detail" ? detailItem()?.Id ?? null : null,
      detailSource: src,
      detailGeneration: src ? getAccountGeneration(src.sourceId, src.userId) : 0,
    };
  }

  function scheduleRefreshAfterPlayback(
    back: AppScreen,
    snapshot: PlaybackRefreshSnapshot,
  ) {
    const seq = ++playbackRefreshSeq;
    void stopPlaybackSession().then(() => {
      if (seq !== playbackRefreshSeq || screen() !== back) return;
      if (back === "detail") {
        if (!snapshot.detailId || detailItem()?.Id !== snapshot.detailId) return;
        if (snapshot.detailSource) {
          const current = detailSource();
          if (
            !current ||
            current.sourceId !== snapshot.detailSource.sourceId ||
            current.userId !== snapshot.detailSource.userId ||
            !isSourceSessionAlive(snapshot.detailSource, snapshot.detailGeneration)
          ) {
            return;
          }
        }
      } else if (back === "shell" && route() !== "home") {
        return;
      }
      refreshAfterPlayback(back);
    });
  }

  function handleExitPlayer() {
    playIntent.invalidate();
    const back = returnScreen();
    if (back === "detail") detailEntry = "resume";
    const snapshot = capturePlaybackRefresh(back);
    screen.set(back);
    scheduleRefreshAfterPlayback(back, snapshot);
  }

  function refreshAfterPlayback(back: AppScreen) {
    if (back === "detail") {
      const currentDetail = detailItem();
      if (currentDetail) void loadMediaDetail(currentDetail.Id, true, detailSource() ?? undefined);
    } else if (back === "shell" && route() === "home") {
      void loadHomeFeed(true);
    }
  }

  const musicSystemMediaHandlers: SystemMediaHandlers = {
    onPlay: () => {
      const status = playbackStatus();
      if (status === "paused" || status === "error" || status === "idle") {
        void togglePlayPause();
      }
    },
    onPause: () => {
      const status = playbackStatus();
      if (status === "playing" || status === "loading") {
        void togglePlayPause();
      }
    },
    onPlayPause: () => {
      void togglePlayPause();
    },
    onStop: () => {
      void stopMusicSession();
    },
    onNext: () => {
      void skipNext();
    },
    onPrevious: () => {
      void skipPrevious();
    },
    onSeekRelative: (offsetSeconds) => {
      void seekMusic(positionSeconds() + offsetSeconds);
    },
    onSeekAbsolute: (seconds) => {
      void seekMusic(seconds);
    },
    onSetVolume: (nextVolume) => {
      void setMusicVolume(nextVolume);
    },
    onSetRate: () => {},
    onRaise: () => {
      if (currentTrack()) nowPlayingOpen.set(true);
    },
  };

  effect(() => {
    const track = currentTrack();
    const focus = musicFocusOwner();
    if (!track) {
      sharedSystemMedia.release("music");
      return;
    }
    if (focus === "music") {
      sharedSystemMedia.claim("music", musicSystemMediaHandlers);
    }
  });

  effect(() => {
    const track = currentTrack();
    if (!track || musicFocusOwner() !== "music") return;
    const status = playbackStatus();
    sharedSystemMedia.sync(
      "music",
      buildMusicSystemMediaSnapshot({
        track,
        server: musicServerForSource(track.sourceId)?.server ?? activeServer(),
        paused: status !== "playing",
        loading: status === "loading",
        error: playbackError(),
        durationSeconds: durationSeconds(),
        positionSeconds: positionSeconds(),
        volume: volume(),
        muted: false,
        canGoNext: queueEntries().length > 1,
        canGoPrevious: queueEntries().length > 0,
      }),
    );
  });

  return (
    <View
      sharedScope={`posters-${posterSession()}`}
      class={screen() === "player" ? "flex-1 text-foreground font-sans" : "flex-1 bg-background text-foreground font-sans"}
      style={{ flex: 1, position: "relative" }}
    >
      <Toaster />

      {addServerOpen() ? (
        <AddServerDialog
          open={addServerOpen()}
          editingServer={editingServer()}
          prefill={serverPrefill()}
          onOpenChange={(open) => {
            addServerOpen.set(open);
            if (!open) {
              editingServer.set(null);
              serverPrefill.set(null);
            }
          }}
          onConnected={handleServerActivated}
        />
      ) : null}

      {screen() === "settings" ? (
        <SettingsPage
          onBack={closeSettingsScreen}
          onAddServer={() => openAddServerDialog()}
          onEditServer={(srv) => openEditServerDialog(srv)}
          onServerSwitched={handleServerActivated}
          onDisconnected={() => {
            playIntent.invalidate();
            void stopMusicSession();
            screen.set("connect");
          }}
        />
      ) : null}

      {screen() === "connect" ? (
        <ConnectScreen
          onConnected={handleServerActivated}
          onOpenSettings={openSettingsScreen}
          onAddServer={(prefill) => openAddServerDialog(prefill)}
          onEditServer={(srv) => openEditServerDialog(srv)}
        />
      ) : null}

      {screen() === "search" ? (
        <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
          <FloatingNav
            route={route()}
            settingsOpen={false}
            showBack
            onBack={() => {
              playIntent.invalidate();
              screen.set(searchBackScreen());
            }}
            serverName={activeServer()?.name ?? null}
            showMusic={showMusicTab()}
            pureMusicOnly={pureMusicOnly()}
            onNavigate={handleNavigate}
            onServerSwitched={handleServerActivated}
            onAddServer={() => openAddServerDialog()}
            onOpenSearch={openSearchScreen}
          />
          <SearchScreen
            restorePoster={restorePoster}
            onOpenDetail={openMediaDetail}
            onPlayItem={handlePlayById}
          />
        </View>
      ) : null}

      {screen() === "detail" ? (
        <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
          <FloatingNav
            route={route()}
            overlay
            scrolled={detailScrolled()}
            scrollY={detailScrollY}
            settingsOpen={false}
            showBack
            onBack={() => {
              playIntent.invalidate();
              returning = origin;
              origin = undefined;
              detailScrolled.set(false);
              detailScrollY.set(0);
              screen.set(detailBackScreen());
            }}
            serverName={activeServer()?.name ?? null}
            showMusic={showMusicTab()}
            pureMusicOnly={pureMusicOnly()}
            onNavigate={handleNavigate}
            onServerSwitched={handleServerActivated}
            onAddServer={() => openAddServerDialog()}
            onOpenSearch={openSearchScreen}
          />
          <DetailScreen
            poster={detailPoster()}
            animateEntry={detailEntry === "open"}
            scrollY={detailScrollY}
            onScrolledChange={(scrolled) => detailScrolled.set(scrolled)}
            onOpenDetail={openMediaDetail}
            onPlayItem={(item, selection) => {
              const intent = playIntent.next();
              if (!playIntent.isCurrent(intent)) return;
              handlePlayRequest(item, selection);
            }}
          />
        </View>
      ) : null}

      {screen() === "player" ? <PlayerScreen onExit={handleExitPlayer} /> : null}

      {screen() === "shell" ? (
        <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
          <FloatingNav
            route={route()}
            overlay
            solidBackdrop={route() !== "home"}
            scrolled={route() === "home" ? homeScrolled() : true}
            scrollY={route() === "home" ? homeScrollY : libraryScrollY}
            settingsOpen={false}
            serverName={activeServer()?.name ?? null}
            showMusic={showMusicTab()}
            pureMusicOnly={pureMusicOnly()}
            onNavigate={handleNavigate}
            onServerSwitched={handleServerActivated}
            onAddServer={() => openAddServerDialog()}
            onOpenSearch={openSearchScreen}
          />

          {route() === "home" ? (
            <HomeScreen
              restorePoster={restorePoster}
              scrollY={homeScrollY}
              onScrolledChange={(scrolled) => homeScrolled.set(scrolled)}
              onOpenDetail={openMediaDetail}
              onSelectLibrary={(libraryId) => {
                selectedSmartCategory.set("all");
                libraryScrollY.set(0);
                route.set("library");
                screen.set("shell");
                void loadLibraryFeed(libraryId);
              }}
              onSelectSmartCategory={(category) => {
                selectedSmartCategory.set(category);
                libraryScrollY.set(0);
                route.set("library");
                screen.set("shell");
                void loadLibraryFeed();
              }}
              onPlayItem={handlePlayById}
            />
          ) : null}

          {route() === "library" || route() === "favorites" ? (
            <LibraryScreen
              restorePoster={restorePoster}
              scrollY={libraryScrollY}
              mode={route() as "library" | "favorites"}
              onOpenDetail={openMediaDetail}
              onPlayItem={handlePlayById}
            />
          ) : null}

          {route() === "music" ? <MusicScreen /> : null}
        </View>
      ) : null}

      {showMiniDock() ? (
        <MusicMiniDock
          track={currentTrack()}
          coverUrl={currentMusicCoverUrl()}
          status={playbackStatus()}
          positionSeconds={positionSeconds()}
          durationSeconds={durationSeconds()}
          volume={volume()}
          shuffle={shuffleEnabled()}
          repeatMode={repeatMode()}
          qualityLabel={audioQualityLabel()}
          onTogglePlay={() => void togglePlayPause()}
          onPrevious={() => void skipPrevious()}
          onNext={() => void skipNext()}
          onSeek={(seconds) => void seekMusic(seconds)}
          onVolumeChange={(nextVolume) => void setMusicVolume(nextVolume)}
          onToggleShuffle={() => {
            toggleShuffle();
          }}
          onCycleRepeat={() => {
            cycleRepeatMode();
          }}
          onExpand={() => nowPlayingOpen.set(true)}
          onOpenLyrics={() => {
            nowPlayingTab.set("lyrics");
            nowPlayingOpen.set(true);
          }}
          onOpenQueue={() => {
            nowPlayingTab.set("queue");
            nowPlayingOpen.set(true);
          }}
          onStop={() => void stopMusicSession()}
        />
      ) : null}

      {showMiniDock() ? (
        <NowPlayingOverlay
          open={showNowPlaying()}
          track={currentTrack()}
          coverUrl={currentMusicCoverUrl()}
          status={playbackStatus()}
          positionSeconds={positionSeconds()}
          durationSeconds={durationSeconds()}
          shuffle={shuffleEnabled()}
          repeatMode={repeatMode()}
          qualityLabel={audioQualityLabel()}
          lyrics={currentLyrics()}
          lyricsLoading={lyricsLoading()}
          queueEntries={queueEntries()}
          activeQueueEntryId={currentTrack()?.queueEntryId ?? null}
          sourceLabel={selectedMusicServer()?.name ?? null}
          playlistReadOnly={Boolean(
            playlistReadOnlyByServer()[
              currentTrack()?.sourceId ?? selectedMusicServerId() ?? selectedMusicServer()?.id ?? ""
            ],
          )}
          activeTab={nowPlayingTab()}
          onTabChange={(tab) => nowPlayingTab.set(tab)}
          onCollapse={() => nowPlayingOpen.set(false)}
          onTogglePlay={() => void togglePlayPause()}
          onPrevious={() => void skipPrevious()}
          onNext={() => void skipNext()}
          onSeek={(seconds) => void seekMusic(seconds)}
          onToggleShuffle={() => {
            toggleShuffle();
          }}
          onCycleRepeat={() => {
            cycleRepeatMode();
          }}
          onAddToPlaylist={() => {
            const track = currentTrack();
            if (!track) return;
            void openMusicPlaylistPicker(
              { sourceId: track.sourceId, userId: track.userId },
              track,
            );
          }}
          onJumpToEntry={(entry) => void jumpToQueueEntry(entry.queueEntryId)}
          onRemoveEntry={(entry) => void removeQueueEntry(entry.queueEntryId)}
        />
      ) : null}

      <MusicPlaylistDialog
        open={musicPlaylistPicker().open}
        playlists={musicPlaylistPicker().playlists}
        loading={musicPlaylistPicker().loading}
        creating={musicPlaylistPicker().submitting}
        error={localizeMusicError(musicPlaylistPicker().error)}
        onRetry={() => void retryMusicPlaylistPicker()}
        onSelectPlaylist={(playlistId) => void submitAddToMusicPlaylist(playlistId)}
        onCreatePlaylist={(name) => void submitCreateMusicPlaylist(name)}
        onClose={closeMusicPlaylistPicker}
      />
    </View>
  );
}

mount(() => (
  <Window id="main" title="Nexus">
    {App}
  </Window>
));
