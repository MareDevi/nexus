import { contentMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Clipboard, reduceMotion, Scroll, Text, View, signal } from "nsh";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Separator,
  Slider,
  Switch,
  toast,
} from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import {
  HWDEC_OPTIONS,
  playbackAutoPlayNext,
  playbackNoticeSeconds,
  playbackCountdownSeconds,
  playbackAutoSkipIntro,
  playbackHwdec,
  playbackMpvConfigDir,
  playbackSkipIntroEnabled,
  playbackSubFontsDir,
  type HwdecMode,
} from "../player/preferences";
import {
  DEFAULT_SYNC_THRESHOLD_OPTIONS,
  authorizeTrackerWithBrowser,
  cancelTrackerAuthorization,
  disconnectTracker,
  flushTrackerRetryQueue,
  getTrackerRedirectUri,
  pendingTrackerCounts,
  discardPendingTrackerData,
  saveTrackerClientSecret,
  saveTrackerManualToken,
  setTrackerAutoSync,
  setTrackerSyncThreshold,
  trackerAccounts,
  trackerAuthStatus,
  trackerExpired,
  trackerAuthorizingId,
  trackerAutoSyncEnabled,
  trackerAutoSyncThreshold,
  trackerClientSecrets,
  trackerRetryQueue,
  updateTrackerAccountConfig,
} from "../../lib/trackers/store";
import { getTrackerAdapter, TRACKER_ORDER, type TrackerId } from "../../lib/trackers/index";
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
  reduceAppMotion,
  setAppearancePreference,
  setRadiusPreference,
  setThemePresetPreference,
} from "../../theme/store";
import {
  activeServer,
  disconnectActiveServer,
  savedServers,
} from "../../lib/emby/store";

import { changeLanguage, language, persistAppConfig } from "../../lib/config";

type SettingsSection = "appearance" | "playback" | "servers" | "trackers";

export interface SettingsScreenProps {
  onDiagnostics: () => void;
  onBack: () => void;
  onOpenConnect: () => void;
}

export function SettingsScreen(props: SettingsScreenProps) {
  const section = signal<SettingsSection>("appearance");
  const sectionMotion = contentMotion(section);
  const pickingDir = signal<"mpv" | "fonts" | null>(null);
  const manualTokens = signal<Record<TrackerId, string>>({
    bangumi: "",
    anilist: "",
    mal: "",
  });
  const confirmDiscard = signal(false);
  const retryingTrackers = signal<boolean>(false);

  function handleHwdec(mode: HwdecMode) {
    playbackHwdec.set(mode);
    persistAppConfig();
  }

  async function handlePickMpvConfigDir() {
    pickingDir.set("mpv");
    try {
      const initial = playbackMpvConfigDir() || ConfigStore.defaultMpvConfigDir();
      const selected = await ConfigStore.pickDirectory("选择 MPV 配置目录", initial);
      if (selected.trim()) {
        playbackMpvConfigDir.set(selected.trim());
        persistAppConfig();
        toast("已选择 MPV 配置目录，下次打开视频时生效");
      }
    } finally {
      pickingDir.set(null);
    }
  }

  async function handlePickSubFontsDir() {
    pickingDir.set("fonts");
    try {
      const selected = await ConfigStore.pickDirectory("选择外挂字幕字体目录", playbackSubFontsDir());
      if (selected.trim()) {
        playbackSubFontsDir.set(selected.trim());
        persistAppConfig();
        toast("已选择字幕字体目录");
      }
    } finally {
      pickingDir.set(null);
    }
  }

  function setManualTokenDraft(id: TrackerId, value: string) {
    manualTokens.set({ ...manualTokens(), [id]: value });
  }

  async function handleFlushRetryQueue() {
    retryingTrackers.set(true);
    try {
      const res = await flushTrackerRetryQueue();
      if (res.succeeded > 0 && res.remaining === 0) {
        toast(`已补发 ${res.succeeded} 条追踪同步记录`);
      } else if (res.succeeded > 0) {
        toast(`已补发 ${res.succeeded} 条，仍有 ${res.remaining} 条待重试`);
      } else {
        toast("重试仍未成功，请检查网络连接");
      }
    } finally {
      retryingTrackers.set(false);
    }
  }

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
            label={t("common.back")}
            icon="chevron-left"
            variant="outline"
            size="sm"
            onPress={props.onBack}
          />
          <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
            {t("common.appSettings")}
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
              label={t("common.appearance")}
              icon="settings-2"
              style={transition()}
              variant={section() === "appearance" ? "secondary" : "ghost"}
              onPress={() => section.set("appearance")}
            />
            <Button
              label={t("common.playback")}
              icon="audio-waveform"
              style={transition()}
              variant={section() === "playback" ? "secondary" : "ghost"}
              onPress={() => section.set("playback")}
            />
            <Button
              label={t("common.servers")}
              icon="cloud"
              style={transition()}
              variant={section() === "servers" ? "secondary" : "ghost"}
              onPress={() => section.set("servers")}
            />
            <Button
              label={t("common.trackers")}
              icon="bookmark"
              style={transition()}
              variant={section() === "trackers" ? "secondary" : "ghost"}
              onPress={() => section.set("trackers")}
            />
            <Separator />
            <Button label={t("common.diagnostics")} icon="file-text" variant="ghost" onPress={props.onDiagnostics} />
          </View>

          <View style={{ flex: 1, gap: 20, ...sectionMotion }}>
            {section() === "appearance" ? (
              <Card>
                <CardHeader>
                  <CardTitle title={t("common.colors")} />
                  <CardDescription
                    description={t("common.scheme", {
                      name: findThemePreset(activePresetId(), allThemePresets()).name,
                      radius: activeRadiusPx(),
                      mode: appearanceMode() === "dark" ? t("common.dark") : appearanceMode() === "light" ? t("common.light") : t("common.system"),
                    })}
                  />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 18 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                      <Text class="text-foreground font-medium">{t("common.language")}</Text>
                      <View class="flex-row gap-2">
                        {([null, "zh-CN", "en"] as const).map(value => (
                          <Button
                            label={value === null ? t("common.system") : value === "en" ? "English" : "简体中文"}
                            size="sm"
                            variant={language() === value ? "default" : "outline"}
                            onPress={() => changeLanguage(value)}
                          />
                        ))}
                      </View>
                    </View>
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1">
                        <Text class="text-foreground font-medium">{t("common.reduceMotion")}</Text>
                        <Text class="text-muted-foreground text-xs">
                          {reduceMotion() ? t("common.systemMotion") : t("common.motionHint")}
                        </Text>
                      </View>
                      <Switch
                        checked={reduceMotion() || reduceAppMotion()}
                        disabled={reduceMotion()}
                        accessibilityLabel={t("common.reduceMotion")}
                        onCheckedChange={e => {
                          const previous = reduceAppMotion();
                          reduceAppMotion.set(e.checked);
                          if (!persistAppConfig()) reduceAppMotion.set(previous);
                        }}
                      />
                    </View>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        {t("common.mode")}
                      </Text>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        <Button
                          label={t("common.system")}
                          size="sm"
                          variant={appearanceMode() === "system" ? "default" : "outline"}
                          onPress={() => handleAppearance("system")}
                        />
                        <Button
                          label={t("common.dark")}
                          size="sm"
                          variant={appearanceMode() === "dark" ? "default" : "outline"}
                          onPress={() => handleAppearance("dark")}
                        />
                        <Button
                          label={t("common.light")}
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

            {section() === "playback" ? (
              <Card>
                <CardHeader>
                  <CardTitle title={t("common.playback")} />
                  <CardDescription description="配置硬件解码、剧集连播、片头片尾跳过、外挂字体目录与自定义高级参数" />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 18 }}>
                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        硬件视频解码
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {HWDEC_OPTIONS.map((opt) => (
                          <Button
                            label={opt.label}
                            size="sm"
                            variant={playbackHwdec() === opt.value ? "default" : "outline"}
                            onPress={() => handleHwdec(opt.value)}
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
                        gap: 16,
                      }}
                    >
                      <View style={{ gap: 2, flex: 1 }}>
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          剧集自动连播
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          临近片尾时提示并自动播放下一集，暂停或缓冲时倒计时暂停
                        </Text>
                      </View>
                      <Switch
                        checked={playbackAutoPlayNext()}
                        accessibilityLabel="剧集自动连播"
                        onCheckedChange={(e) => {
                          playbackAutoPlayNext.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>

                    {playbackAutoPlayNext() ? (
                      <View class="gap-3">
                        <Text class="text-foreground">结束前 {playbackNoticeSeconds()} 秒提示</Text>
                        <Slider
                          min={5} max={180} step={1}
                          accessibilityLabel="结束前提示秒数"
                          value={[playbackNoticeSeconds()]}
                          onValueChange={(e) => playbackNoticeSeconds.set(e.value[0])}
                          onValueCommit={() => persistAppConfig()}
                        />
                        <Text class="text-foreground">提示后 {playbackCountdownSeconds()} 秒播放下一集</Text>
                        <Slider
                          min={3} max={30} step={1}
                          accessibilityLabel="连播倒计时秒数"
                          value={[playbackCountdownSeconds()]}
                          onValueChange={(e) => playbackCountdownSeconds.set(e.value[0])}
                          onValueCommit={() => persistAppConfig()}
                        />
                        <Text class="text-muted-foreground">
                          {playbackNoticeSeconds() > playbackCountdownSeconds()
                            ? `正常倍速连续播放时，约提前 ${playbackNoticeSeconds() - playbackCountdownSeconds()} 秒切集`
                            : "本集播完时将直接播放下一集"}
                        </Text>
                        <Button label="恢复连播默认值" size="sm" variant="outline" onPress={() => {
                          playbackNoticeSeconds.set(15);
                          playbackCountdownSeconds.set(10);
                          persistAppConfig();
                        }} />
                      </View>
                    ) : null}

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 16,
                      }}
                    >
                      <View style={{ gap: 2, flex: 1 }}>
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          跳过片头 / 片尾提示
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          进入片头或片尾区间时在右下角显示快捷键跳过胶囊按钮（Enter）
                        </Text>
                      </View>
                      <Switch
                        checked={playbackSkipIntroEnabled()}
                        accessibilityLabel="跳过片头片尾提示"
                        onCheckedChange={(e) => {
                          playbackSkipIntroEnabled.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 16,
                      }}
                    >
                      <View style={{ gap: 2, flex: 1 }}>
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          自动跳过片头
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          检测到片头区间时无需按键直接跳过
                        </Text>
                      </View>
                      <Switch
                        checked={playbackAutoSkipIntro()}
                        accessibilityLabel="自动跳过片头"
                        onCheckedChange={(e) => {
                          playbackAutoSkipIntro.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>

                    <Separator />

                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        外挂字幕字体目录
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        用于特效字幕缺字回退（例如 ~/.local/share/fonts/anime）
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Input
                            value={playbackSubFontsDir()}
                            placeholder="留空则使用系统默认字体目录"
                            onChange={(e) => {
                              playbackSubFontsDir.set(e.value);
                              persistAppConfig();
                            }}
                          />
                        </View>
                        <Button
                          label={pickingDir() === "fonts" ? "选择中…" : "选择目录"}
                          icon="folder"
                          size="sm"
                          variant="outline"
                          disabled={pickingDir() !== null}
                          onPress={() => void handlePickSubFontsDir()}
                        />
                        {playbackSubFontsDir() ? (
                          <Button
                            label="清空"
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              playbackSubFontsDir.set("");
                              persistAppConfig();
                            }}
                          />
                        ) : null}
                      </View>
                    </View>

                    <Separator />

                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        自定义 MPV 配置目录
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        选择本机 MPV 配置文件夹（如 {ConfigStore.defaultMpvConfigDir()}），自动加载其中的 mpv.conf、input.conf（支持着色器切换快捷键）、着色器与字体，下次打开视频时生效
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Input
                            value={playbackMpvConfigDir()}
                            placeholder="未选择（使用 Nexus 默认播放参数）"
                            onChange={(e) => {
                              playbackMpvConfigDir.set(e.value);
                              persistAppConfig();
                            }}
                          />
                        </View>
                        <Button
                          label={pickingDir() === "mpv" ? "选择中…" : "选择目录"}
                          icon="folder"
                          size="sm"
                          variant="default"
                          disabled={pickingDir() !== null}
                          onPress={() => void handlePickMpvConfigDir()}
                        />
                        {!playbackMpvConfigDir() ? (
                          <Button
                            label="使用 ~/.config/mpv"
                            size="sm"
                            variant="outline"
                            onPress={() => {
                              playbackMpvConfigDir.set(ConfigStore.defaultMpvConfigDir());
                              persistAppConfig();
                              toast("已选用默认 MPV 配置目录");
                            }}
                          />
                        ) : (
                          <Button
                            label="清除"
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              playbackMpvConfigDir.set("");
                              persistAppConfig();
                            }}
                          />
                        )}
                      </View>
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
                            if (disconnectActiveServer()) props.onOpenConnect();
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
                  <CardTitle title={t("common.trackers")} />
                  <CardDescription description="绑定 Bangumi、AniList 或 MyAnimeList 账号，自动同步观影进度与评分" />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 18 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 16,
                      }}
                    >
                      <View style={{ gap: 2, flex: 1 }}>
                        <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                          播放达标时自动同步进度
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          当前阈值：观看超过 {trackerAutoSyncThreshold()}% 时自动上报至已启用平台
                        </Text>
                      </View>
                      <Switch
                        checked={trackerAutoSyncEnabled()}
                        accessibilityLabel="播放达标时自动同步进度"
                        onCheckedChange={(e) => setTrackerAutoSync(e.checked)}
                      />
                    </View>

                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 12.5 }}>
                        自动同步进度阈值
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {DEFAULT_SYNC_THRESHOLD_OPTIONS.map((pct) => (
                          <Button
                            label={`${pct}%`}
                            size="sm"
                            variant={trackerAutoSyncThreshold() === pct ? "default" : "outline"}
                            onPress={() => setTrackerSyncThreshold(pct)}
                          />
                        ))}
                      </View>
                    </View>

                    {(() => {
                      const { bindings, retries } = pendingTrackerCounts();
                      if (!bindings && !retries) return null;
                      return (
                        <View class="border-t border-border pt-4" style={{ gap: 8 }}>
                          <Text class="text-foreground font-medium">待确认的追踪记录</Text>
                          <Text class="text-muted-foreground">
                            {bindings} 条绑定和 {retries} 条重试任务尚未确认归属，已暂停发送。可在作品详情重新绑定。
                          </Text>
                          {confirmDiscard() ? (
                            <View style={{ gap: 8 }}>
                              <Text class="text-foreground">丢弃全部待确认记录后无法恢复。当前绑定和同步队列不受影响。</Text>
                              <View style={{ flexDirection: "row", gap: 8 }}>
                                <Button label={t("common.cancel")} size="sm" variant="outline" onPress={() => confirmDiscard.set(false)} />
                                <Button label="确认丢弃" size="sm" variant="destructive" onPress={() => {
                                  confirmDiscard.set(false);
                                  discardPendingTrackerData();
                                }} />
                              </View>
                            </View>
                          ) : (
                            <Button label="丢弃待确认记录" size="sm" variant="outline" onPress={() => confirmDiscard.set(true)} />
                          )}
                        </View>
                      );
                    })()}

                    {trackerRetryQueue().length > 0 ? (
                      <View
                        class="border-t border-border pt-4"
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 12,
                        }}
                      >
                        <View style={{ gap: 2, flex: 1 }}>
                          <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                            待重试同步任务（{trackerRetryQueue().length}）
                          </Text>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            最近失败：{trackerRetryQueue()[0]?.title} · {trackerRetryQueue()[0]?.lastError ?? "网络异常"}
                          </Text>
                        </View>
                        <Button
                          label={retryingTrackers() ? "重试中…" : "立即重试"}
                          size="sm"
                          variant="outline"
                          disabled={retryingTrackers()}
                          onPress={() => void handleFlushRetryQueue()}
                        />
                      </View>
                    ) : null}

                    {TRACKER_ORDER.map((id) => {
                      const adapter = getTrackerAdapter(id);
                      const cfg = trackerAccounts()[id];
                      const connected = trackerAuthStatus()[id];
                      const busy = trackerAuthorizingId() === id;
                      const tokenDraft = manualTokens()[id];
                      const secretVal = trackerClientSecrets()[id];
                      const redirectUri = getTrackerRedirectUri(id);

                      return (
                        <View class="border-t border-border pt-4" style={{ gap: 12 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 12,
                            }}
                          >
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                              <Text class="text-foreground font-semibold" style={{ fontSize: 14 }}>
                                {adapter.displayName}
                              </Text>
                              <Badge
                                label={connected ? "已连接" : trackerExpired(id) ? "已过期，请重新授权" : "未授权"}
                                variant={connected ? "default" : "secondary"}
                              />
                            </View>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                                自动同步
                              </Text>
                              <Switch
                                checked={cfg.enabled}
                                accessibilityLabel={`启用 ${adapter.displayName} 自动同步`}
                                onCheckedChange={(e) =>
                                  updateTrackerAccountConfig(id, { enabled: e.checked })
                                }
                              />
                            </View>
                          </View>

                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                              平台应用回调地址（Redirect URL）请填写：{redirectUri}
                            </Text>
                            <Button
                              icon="copy"
                              size="icon-sm"
                              variant="ghost"
                              accessibilityLabel={`复制 ${adapter.displayName} 回调地址`}
                              onPress={() => {
                                void Clipboard.writeText(redirectUri).then((res) => {
                                  toast(
                                    res === "failed"
                                      ? "复制回调地址失败"
                                      : `已复制 ${adapter.displayName} 回调地址`,
                                  );
                                });
                              }}
                            />
                          </View>

                          <View style={{ flexDirection: "row", gap: 10 }}>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                应用 Client ID
                              </Text>
                              <Input
                                value={cfg.clientId}
                                placeholder={`填写 ${adapter.displayName} Client ID`}
                                onChange={(e) =>
                                  updateTrackerAccountConfig(id, { clientId: e.value })
                                }
                              />
                            </View>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                {id === "mal" ? "应用 Client Secret（可选）" : "应用 Client Secret"}
                              </Text>
                              <Input
                                value={secretVal}
                                type="password"
                                placeholder={`填写 ${adapter.displayName} Client Secret`}
                                onChange={(e) => saveTrackerClientSecret(id, e.value)}
                              />
                            </View>
                          </View>

                          <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-end" }}>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                或直接粘贴个人访问令牌（无需配置回调地址）
                              </Text>
                              <Input
                                value={tokenDraft}
                                type="password"
                                placeholder="粘贴访问令牌后点击保存"
                                onChange={(e) => setManualTokenDraft(id, e.value)}
                              />
                            </View>
                            <Button
                              label="保存令牌"
                              size="sm"
                              variant="outline"
                              disabled={!tokenDraft.trim()}
                              onPress={() => {
                                if (saveTrackerManualToken(id, tokenDraft)) {
                                  setManualTokenDraft(id, "");
                                }
                              }}
                            />
                          </View>

                          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                            <Button
                              label={busy ? "等待浏览器授权…" : "浏览器授权"}
                              size="sm"
                              variant="default"
                              disabled={busy}
                              onPress={() => void authorizeTrackerWithBrowser(id)}
                            />
                            {busy ? (
                              <Button
                                label="取消等待"
                                size="sm"
                                variant="outline"
                                onPress={() => cancelTrackerAuthorization()}
                              />
                            ) : null}
                            {connected || trackerExpired(id) ? (
                              <Button
                                label="断开连接"
                                size="sm"
                                variant="ghost"
                                onPress={() => disconnectTracker(id)}
                              />
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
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
