import { mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Toaster } from "nsh-shadcn";
import { FloatingNav, type TopRoute } from "./src/components/FloatingNav";
import { ConnectScreen } from "./src/features/servers/ConnectScreen";
import { SettingsScreen } from "./src/features/settings/SettingsScreen";
import { activeLibraryViews, activeServer, bootstrapAppState } from "./src/lib/emby/store";

bootstrapAppState();

type AppScreen = "connect" | "shell" | "settings";

function App() {
  const screen = signal<AppScreen>(activeServer() ? "shell" : "connect");
  const route = signal<TopRoute>("home");

  return (
    <View class="flex-1 bg-background" style={{ flex: 1 }}>
      <Toaster />

      {screen() === "connect" ? (
        <ConnectScreen
          onConnected={() => {
            route.set("home");
            screen.set("shell");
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

      {screen() === "shell" ? (
        <View class="flex-1 bg-background" style={{ flex: 1 }}>
          <FloatingNav
            route={route()}
            serverName={activeServer()?.name ?? null}
            onNavigate={(next) => {
              if (next === "settings") {
                screen.set("settings");
              } else {
                route.set(next);
              }
            }}
            onOpenConnect={() => screen.set("connect")}
          />

          <View class="p-10" style={{ flex: 1, gap: 20 }}>
            <Card>
              <CardHeader>
                <CardTitle title={`已连接 · ${activeServer()?.name ?? "Emby"}`} />
                <CardDescription description="阶段 1 认证与媒体库拉取已就绪，下一阶段将构建全宽首页与海报画廊" />
              </CardHeader>
              <CardContent>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {activeLibraryViews().length === 0 ? (
                    <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                      未获取到媒体库视图
                    </Text>
                  ) : (
                    activeLibraryViews().map((lib) => (
                      <Badge label={lib.Name} variant="secondary" />
                    ))
                  )}
                </View>
              </CardContent>
            </Card>
          </View>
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
