import { Scroll, Text, View, signal } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Separator,
  Switch,
  toast,
} from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import {
  RADIUS_PRESETS,
  findThemePreset,
  type AppearanceMode,
  type RadiusPresetPx,
} from "../../theme/presets";
import {
  activePresetId,
  activeRadiusPx,
  allThemePresets,
  appearanceMode,
  loadCustomThemesFromJsonList,
  playerForceDark,
  setAppearancePreference,
  setRadiusPreference,
  setThemePresetPreference,
} from "../../theme/store";
import {
  activeServer,
  disconnectActiveServer,
  persistAppConfig,
  savedServers,
} from "../../lib/emby/store";

type SettingsSection = "appearance" | "servers" | "trackers";

export interface SettingsScreenProps {
  onDiagnostics: () => void;
  onBack: () => void;
  onOpenConnect: () => void;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const section = signal<SettingsSection>("appearance");

  function handleAppearance(mode: AppearanceMode) {
    setAppearancePreference(mode);
    persistAppConfig();
  }

  function handlePreset(presetId: string) {
    setThemePresetPreference(presetId);
    persistAppConfig();
  }

  function handleRadius(px: RadiusPresetPx) {
    setRadiusPreference(px);
    persistAppConfig();
  }

  function handleReloadCustomThemes() {
    const count = loadCustomThemesFromJsonList(ConfigStore.listCustomThemes());
    toast(count > 0 ? `已加载 ${count} 套自定义主题` : "主题目录中暂无自定义 JSON 文件");
  }

  return (
    <View class="flex-1 bg-background" style={{ flex: 1 }}>
      <View
        class="w-full px-8 py-4 border-b border-border"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Button
            label="返回"
            icon="chevron-left"
            variant="outline"
            size="sm"
            onPress={props.onBack}
          />
          <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
            应用设置
          </Text>
        </View>
        {activeServer() ? <Badge label={activeServer()!.name} variant="secondary" /> : null}
      </View>

      <Scroll style={{ flex: 1 }} contentStyle={{ width: "100%" }} smoothWheel>
        <View
          style={{
            width: "100%",
            maxWidth: 1080,
            alignSelf: "center",
            flexDirection: "row",
            padding: 32,
            gap: 36,
          }}
        >
          <View style={{ width: 210, gap: 6 }}>
            <Button
              label="外观与主题"
              icon="settings-2"
              variant={section() === "appearance" ? "secondary" : "ghost"}
              onPress={() => section.set("appearance")}
            />
            <Button
              label="服务器管理"
              icon="cloud"
              variant={section() === "servers" ? "secondary" : "ghost"}
              onPress={() => section.set("servers")}
            />
            <Button
              label="追踪平台同步"
              icon="bookmark"
              variant={section() === "trackers" ? "secondary" : "ghost"}
              onPress={() => section.set("trackers")}
            />
            <Separator />
            <Button label="日志与诊断" icon="file-text" variant="ghost" onPress={props.onDiagnostics} />
          </View>

          <View style={{ flex: 1, gap: 20 }}>
            {section() === "appearance" ? (
              <Card>
                <CardHeader>
                  <CardTitle title="外观与配色主题" />
                  <CardDescription
                    description={`当前方案：${findThemePreset(activePresetId(), allThemePresets()).name} · 圆角 ${activeRadiusPx()}px · ${appearanceMode() === "dark" ? "深色" : appearanceMode() === "light" ? "浅色" : "跟随系统"}`}
                  />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 18 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        明暗模式
                      </Text>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Button
                          label="跟随系统"
                          size="sm"
                          variant={appearanceMode() === "system" ? "default" : "outline"}
                          onPress={() => handleAppearance("system")}
                        />
                        <Button
                          label="深色"
                          size="sm"
                          variant={appearanceMode() === "dark" ? "default" : "outline"}
                          onPress={() => handleAppearance("dark")}
                        />
                        <Button
                          label="浅色"
                          size="sm"
                          variant={appearanceMode() === "light" ? "default" : "outline"}
                          onPress={() => handleAppearance("light")}
                        />
                      </View>
                    </View>

                    <Separator />

                    <View style={{ gap: 10 }}>
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          配色方案
                        </Text>
                        <Button
                          label="重新扫描自定义主题"
                          icon="refresh-cw"
                          size="sm"
                          variant="outline"
                          onPress={handleReloadCustomThemes}
                        />
                      </View>

                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                        {allThemePresets().map((preset) => (
                          <Button
                            label={preset.name}
                            variant={activePresetId() === preset.id ? "default" : "outline"}
                            size="sm"
                            onPress={() => handlePreset(preset.id)}
                          />
                        ))}
                      </View>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        自定义主题目录：{ConfigStore.configDir()}/themes/
                      </Text>
                    </View>

                    <Separator />

                    <View style={{ gap: 10 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        组件圆角预设
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {RADIUS_PRESETS.map((item) => (
                          <Button
                            label={item.label}
                            size="sm"
                            variant={activeRadiusPx() === item.px ? "default" : "outline"}
                            onPress={() => handleRadius(item.px)}
                          />
                        ))}
                      </View>
                    </View>

                    <Separator />

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <View style={{ gap: 2 }}>
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          播放器始终保持深色观影模式
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          浅色主题下进入全屏播放时自动切换为暗色控制栏
                        </Text>
                      </View>
                      <Switch
                        checked={playerForceDark()}
                        accessibilityLabel="播放器始终保持深色观影模式"
                        onCheckedChange={(e) => {
                          playerForceDark.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>
                  </View>
                </CardContent>
              </Card>
            ) : null}

            {section() === "servers" ? (
              <Card>
                <CardHeader>
                  <CardTitle title="已连接的 Emby 服务器" />
                  <CardDescription description="管理已保存的服务器列表或切换当前会话" />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 12 }}>
                    <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                      当前已保存 {savedServers().length} 台服务器。
                    </Text>
                    <View style={{ flexDirection: "row", gap: 10 }}>
                      <Button
                        label="添加或切换服务器"
                        variant="default"
                        size="sm"
                        onPress={props.onOpenConnect}
                      />
                      {activeServer() ? (
                        <Button
                          label="断开当前连接"
                          variant="outline"
                          size="sm"
                          onPress={() => {
                            disconnectActiveServer();
                            props.onOpenConnect();
                          }}
                        />
                      ) : null}
                    </View>
                  </View>
                </CardContent>
              </Card>
            ) : null}

            {section() === "trackers" ? (
              <Card>
                <CardHeader>
                  <CardTitle title="追踪平台同步" />
                  <CardDescription description="将在阶段 4 接入 AniList、Bangumi 与 MyAnimeList 双向同步" />
                </CardHeader>
                <CardContent>
                  <View style={{ flexDirection: "row", gap: 10 }}>
                    <Badge label="Bangumi · 待接入" variant="secondary" />
                    <Badge label="AniList · 待接入" variant="secondary" />
                    <Badge label="MyAnimeList · 待接入" variant="secondary" />
                  </View>
                </CardContent>
              </Card>
            ) : null}
          </View>
        </View>
      </Scroll>
    </View>
  );
}
