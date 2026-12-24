import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Toaster, toast } from "nsh-shadcn";
import { CommandSearch } from "./src/components/CommandSearch";
import { FloatingNav, type TopRoute } from "./src/components/FloatingNav";
import { DetailScreen } from "./src/features/detail/DetailScreen";
import { HomeScreen } from "./src/features/home/HomeScreen";
import { LibraryScreen } from "./src/features/library/LibraryScreen";
import {
  loadFavoritesFeed,
  loadHomeFeed,
  loadLibraryFeed,
  loadMediaDetail,
  resetMediaCaches,
} from "./src/features/media/store";
import { ConnectScreen } from "./src/features/servers/ConnectScreen";
import { SettingsScreen } from "./src/features/settings/SettingsScreen";
import type { EmbyMediaItem } from "./src/lib/emby/media";
import { activeServer, bootstrapAppState } from "./src/lib/emby/store";

bootstrapAppState();

type AppScreen = "connect" | "shell" | "detail" | "settings";

function App() {
  const screen = signal<AppScreen>(activeServer() ? "shell" : "connect");
  const route = signal<TopRoute>("home");
  const searchOpen = signal<boolean>(false);

  if (activeServer()) {
    void loadHomeFeed();
  }

  function openMediaDetail(itemId: string) {
    screen.set("detail");
    void loadMediaDetail(itemId);
  }

  function handleNavigate(next: TopRoute) {
    if (next === "settings") {
      screen.set("settings");
      return;
    }
    route.set(next);
    screen.set("shell");
    if (next === "home") void loadHomeFeed();
    if (next === "library") void loadLibraryFeed();
    if (next === "favorites") void loadFavoritesFeed();
  }

  function handlePlayRequest(item: EmbyMediaItem) {
    toast(`准备播放「${item.Name}」（MPV 渲染引擎将在阶段 3 接入）`);
  }

  return (
    <View class="flex-1 bg-background text-foreground" style={{ flex: 1 }}>
      <Toaster />

      <CommandSearch
        open={searchOpen()}
        onOpenChange={(open) => searchOpen.set(open)}
        onSelectMedia={(itemId) => openMediaDetail(itemId)}
        onOpenSettings={() => screen.set("settings")}
        onOpenConnect={() => screen.set("connect")}
      />

      {screen() === "connect" ? (
        <ConnectScreen
          onConnected={() => {
            resetMediaCaches();
            route.set("home");
            screen.set("shell");
            void loadHomeFeed(true);
          }}
          onOpenSettings={() => screen.set("settings")}
        />
      ) : null}

      {screen() === "settings" ? (
        <SettingsScreen
          onBack={() => screen.set(activeServer() ? "shell" : "connect")}
          onOpenConnect={() => screen.set("connect")}
        />
      ) : null}

      {screen() === "detail" ? (
        <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
          <FloatingNav
            route={route()}
            overlay
            showBack
            onBack={() => screen.set("shell")}
            serverName={activeServer()?.name ?? null}
            onNavigate={handleNavigate}
            onOpenConnect={() => screen.set("connect")}
            onOpenSearch={() => searchOpen.set(true)}
          />
          <DetailScreen
            onOpenDetail={openMediaDetail}
            onPlayItem={(item) => handlePlayRequest(item)}
          />
        </View>
      ) : null}

      {screen() === "shell" ? (
        <View class="flex-1 bg-background" style={{ flex: 1, position: "relative" }}>
          <FloatingNav
            route={route()}
            overlay={route() === "home"}
            serverName={activeServer()?.name ?? null}
            onNavigate={handleNavigate}
            onOpenConnect={() => screen.set("connect")}
            onOpenSearch={() => searchOpen.set(true)}
          />

          {route() === "home" ? (
            <HomeScreen
              onOpenDetail={openMediaDetail}
              onSelectLibrary={(libraryId) => {
                route.set("library");
                screen.set("shell");
                void loadLibraryFeed(libraryId);
              }}
              onPlayItem={handlePlayRequest}
            />
          ) : null}

          {route() === "library" || route() === "favorites" ? (
            <LibraryScreen mode={route() as "library" | "favorites"} onOpenDetail={openMediaDetail} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

mount(() => (
  <Window id="main" title="Nexus">
    {App}
  </Window>
));
