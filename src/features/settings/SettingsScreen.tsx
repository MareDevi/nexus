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
  themePresetName,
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
import { ShaderSettingsSection } from "./ShaderSettingsSection";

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
    trakt: "",
    simkl: "",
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
      const selected = await ConfigStore.pickDirectory(t("settings.pickMpvDirTitle"), initial);
      if (selected.trim()) {
        playbackMpvConfigDir.set(selected.trim());
        persistAppConfig();
        toast(t("settings.mpvDirSelected"));
      }
    } finally {
      pickingDir.set(null);
    }
  }

  async function handlePickSubFontsDir() {
    pickingDir.set("fonts");
    try {
      const selected = await ConfigStore.pickDirectory(t("settings.pickSubFontsDirTitle"), playbackSubFontsDir());
      if (selected.trim()) {
        playbackSubFontsDir.set(selected.trim());
        persistAppConfig();
        toast(t("settings.subFontsDirSelected"));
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
        toast(t("settings.retrySynced", { count: res.succeeded }));
      } else if (res.succeeded > 0) {
        toast(t("settings.retryPartial", { count: res.succeeded, remaining: res.remaining }));
      } else {
        toast(t("settings.retryFailed"));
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
    toast(count > 0 ? t("settings.customThemesLoaded", { count }) : t("settings.customThemesEmpty"));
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
                      name: themePresetName(findThemePreset(activePresetId(), allThemePresets())),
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
                          {t("settings.colorSchemes")}
                        </Text>
                        <Button
                          label={t("settings.rescanThemes")}
                          icon="refresh-cw"
                          size="sm"
                          variant="outline"
                          onPress={handleReloadCustomThemes}
                        />
                      </View>

                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                        {allThemePresets().map((preset) => (
                          <Button
                            label={themePresetName(preset)}
                            variant={activePresetId() === preset.id ? "default" : "outline"}
                            size="sm"
                            onPress={() => handlePreset(preset.id)}
                          />
                        ))}
                      </View>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        {t("settings.customThemeDir", { path: `${ConfigStore.configDir()}/themes/` })}
                      </Text>
                    </View>

                    <Separator />

                    <View style={{ gap: 10 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        {t("settings.radiusPresets")}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {RADIUS_PRESETS.map((item) => (
                          <Button
                            label={t(item.labelKey)}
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
                          {t("settings.playerForceDark")}
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {t("settings.playerForceDarkHint")}
                        </Text>
                      </View>
                      <Switch
                        checked={playerForceDark()}
                        accessibilityLabel={t("settings.playerForceDark")}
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
                  <CardDescription description={t("settings.playbackDescription")} />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 18 }}>
                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        {t("settings.hwdec")}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {HWDEC_OPTIONS.map((opt) => (
                          <Button
                            label={t(opt.labelKey)}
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
                          {t("settings.autoPlayNext")}
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {t("settings.autoPlayNextHint")}
                        </Text>
                      </View>
                      <Switch
                        checked={playbackAutoPlayNext()}
                        accessibilityLabel={t("settings.autoPlayNext")}
                        onCheckedChange={(e) => {
                          playbackAutoPlayNext.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>

                    {playbackAutoPlayNext() ? (
                      <View class="gap-3">
                        <Text class="text-foreground">
                          {t("settings.noticeBeforeEnd", { seconds: playbackNoticeSeconds() })}
                        </Text>
                        <Slider
                          min={5} max={180} step={1}
                          accessibilityLabel={t("settings.noticeSecondsLabel")}
                          value={[playbackNoticeSeconds()]}
                          onValueChange={(e) => playbackNoticeSeconds.set(e.value[0])}
                          onValueCommit={() => persistAppConfig()}
                        />
                        <Text class="text-foreground">
                          {t("settings.playAfterCountdown", { seconds: playbackCountdownSeconds() })}
                        </Text>
                        <Slider
                          min={3} max={30} step={1}
                          accessibilityLabel={t("settings.countdownSecondsLabel")}
                          value={[playbackCountdownSeconds()]}
                          onValueChange={(e) => playbackCountdownSeconds.set(e.value[0])}
                          onValueCommit={() => persistAppConfig()}
                        />
                        <Text class="text-muted-foreground">
                          {playbackNoticeSeconds() > playbackCountdownSeconds()
                            ? t("settings.advanceEarlier", { seconds: playbackNoticeSeconds() - playbackCountdownSeconds() })
                            : t("settings.advanceAtEnd")}
                        </Text>
                        <Button label={t("settings.restoreAutoPlayDefaults")} size="sm" variant="outline" onPress={() => {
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
                          {t("settings.skipIntroPrompt")}
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {t("settings.skipIntroPromptHint")}
                        </Text>
                      </View>
                      <Switch
                        checked={playbackSkipIntroEnabled()}
                        accessibilityLabel={t("settings.skipIntroPromptLabel")}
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
                          {t("settings.autoSkipIntro")}
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {t("settings.autoSkipIntroHint")}
                        </Text>
                      </View>
                      <Switch
                        checked={playbackAutoSkipIntro()}
                        accessibilityLabel={t("settings.autoSkipIntroLabel")}
                        onCheckedChange={(e) => {
                          playbackAutoSkipIntro.set(e.checked);
                          persistAppConfig();
                        }}
                      />
                    </View>

                    <Separator />

                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                        {t("settings.subFontsDir")}
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        {t("settings.subFontsDirHint")}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Input
                            value={playbackSubFontsDir()}
                            placeholder={t("settings.subFontsDirPlaceholder")}
                            onChange={(e) => {
                              playbackSubFontsDir.set(e.value);
                              persistAppConfig();
                            }}
                          />
                        </View>
                        <Button
                          label={pickingDir() === "fonts" ? t("settings.choosing") : t("settings.chooseFolder")}
                          icon="folder"
                          size="sm"
                          variant="outline"
                          disabled={pickingDir() !== null}
                          onPress={() => void handlePickSubFontsDir()}
                        />
                        {playbackSubFontsDir() ? (
                          <Button
                            label={t("settings.clear")}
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
                        {t("settings.mpvConfigDir")}
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        {t("settings.mpvConfigDirHint", { path: ConfigStore.defaultMpvConfigDir() })}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Input
                            value={playbackMpvConfigDir()}
                            placeholder={t("settings.mpvConfigDirPlaceholder")}
                            onChange={(e) => {
                              playbackMpvConfigDir.set(e.value);
                              persistAppConfig();
                            }}
                          />
                        </View>
                        <Button
                          label={pickingDir() === "mpv" ? t("settings.choosing") : t("settings.chooseFolder")}
                          icon="folder"
                          size="sm"
                          variant="default"
                          disabled={pickingDir() !== null}
                          onPress={() => void handlePickMpvConfigDir()}
                        />
                        {!playbackMpvConfigDir() ? (
                          <Button
                            label={t("settings.useDefaultMpvDir")}
                            size="sm"
                            variant="outline"
                            onPress={() => {
                              playbackMpvConfigDir.set(ConfigStore.defaultMpvConfigDir());
                              persistAppConfig();
                              toast(t("settings.defaultMpvDirSelected"));
                            }}
                          />
                        ) : (
                          <Button
                            label={t("settings.remove")}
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

                    <Separator />

                    <ShaderSettingsSection />
                  </View>
                </CardContent>
              </Card>
            ) : null}

            {section() === "servers" ? (
              <Card>
                <CardHeader>
                  <CardTitle title={t("settings.serversTitle")} />
                  <CardDescription description={t("settings.serversDescription")} />
                </CardHeader>
                <CardContent>
                  <View style={{ gap: 12 }}>
                    <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                      {t("settings.savedServersCount", { count: savedServers().length })}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 10 }}>
                      <Button
                        label={t("settings.addOrSwitchServer")}
                        variant="default"
                        size="sm"
                        onPress={props.onOpenConnect}
                      />
                      {activeServer() ? (
                        <Button
                          label={t("settings.disconnectCurrent")}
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
                  <CardDescription description={t("settings.trackersDescription")} />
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
                          {t("settings.autoSyncOnThreshold")}
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {t("settings.autoSyncThresholdHint", { percent: trackerAutoSyncThreshold() })}
                        </Text>
                      </View>
                      <Switch
                        checked={trackerAutoSyncEnabled()}
                        accessibilityLabel={t("settings.autoSyncOnThreshold")}
                        onCheckedChange={(e) => setTrackerAutoSync(e.checked)}
                      />
                    </View>

                    <View style={{ gap: 8 }}>
                      <Text class="text-foreground font-medium" style={{ fontSize: 12.5 }}>
                        {t("settings.autoSyncThreshold")}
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
                          <Text class="text-foreground font-medium">{t("settings.pendingTrackerRecords")}</Text>
                          <Text class="text-muted-foreground">
                            {t("settings.pendingTrackerHint", { bindings, retries })}
                          </Text>
                          {confirmDiscard() ? (
                            <View style={{ gap: 8 }}>
                              <Text class="text-foreground">{t("settings.discardPendingWarning")}</Text>
                              <View style={{ flexDirection: "row", gap: 8 }}>
                                <Button label={t("common.cancel")} size="sm" variant="outline" onPress={() => confirmDiscard.set(false)} />
                                <Button label={t("settings.confirmDiscard")} size="sm" variant="destructive" onPress={() => {
                                  confirmDiscard.set(false);
                                  discardPendingTrackerData();
                                }} />
                              </View>
                            </View>
                          ) : (
                            <Button label={t("settings.discardPending")} size="sm" variant="outline" onPress={() => confirmDiscard.set(true)} />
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
                            {t("settings.retryQueueTitle", { count: trackerRetryQueue().length })}
                          </Text>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {t("settings.retryQueueLatest", {
                              title: trackerRetryQueue()[0]?.title,
                              error: trackerRetryQueue()[0]?.lastError ?? t("settings.networkError"),
                            })}
                          </Text>
                        </View>
                        <Button
                          label={retryingTrackers() ? t("settings.retrying") : t("settings.retryNow")}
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
                                label={connected ? t("settings.connected") : trackerExpired(id) ? t("settings.expiredReauthorize") : t("settings.unauthorized")}
                                variant={connected ? "default" : "secondary"}
                              />
                            </View>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                                {t("settings.autoSync")}
                              </Text>
                              <Switch
                                checked={cfg.enabled}
                                accessibilityLabel={t("settings.enableAutoSyncLabel", { name: adapter.displayName })}
                                onCheckedChange={(e) =>
                                  updateTrackerAccountConfig(id, { enabled: e.checked })
                                }
                              />
                            </View>
                          </View>

                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                              {t("settings.redirectUrlHint", { uri: redirectUri })}
                            </Text>
                            <Button
                              icon="copy"
                              size="icon-sm"
                              variant="ghost"
                              accessibilityLabel={t("settings.copyRedirectLabel", { name: adapter.displayName })}
                              onPress={() => {
                                void Clipboard.writeText(redirectUri).then((res) => {
                                  toast(
                                    res === "failed"
                                      ? t("settings.copyRedirectFailed")
                                      : t("settings.copyRedirectDone", { name: adapter.displayName }),
                                  );
                                });
                              }}
                            />
                          </View>

                          <View style={{ flexDirection: "row", gap: 10 }}>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                {t("settings.clientId")}
                              </Text>
                              <Input
                                value={cfg.clientId}
                                placeholder={t("settings.clientIdPlaceholder", { name: adapter.displayName })}
                                onChange={(e) =>
                                  updateTrackerAccountConfig(id, { clientId: e.value })
                                }
                              />
                            </View>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                {id === "mal" ? t("settings.clientSecretOptional") : t("settings.clientSecret")}
                              </Text>
                              <Input
                                value={secretVal}
                                type="password"
                                placeholder={t("settings.clientSecretPlaceholder", { name: adapter.displayName })}
                                onChange={(e) => saveTrackerClientSecret(id, e.value)}
                              />
                            </View>
                          </View>

                          <View style={{ flexDirection: "row", gap: 10, alignItems: "flex-end" }}>
                            <View style={{ flex: 1, gap: 4 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                {t("settings.manualTokenHint")}
                              </Text>
                              <Input
                                value={tokenDraft}
                                type="password"
                                placeholder={t("settings.manualTokenPlaceholder")}
                                onChange={(e) => setManualTokenDraft(id, e.value)}
                              />
                            </View>
                            <Button
                              label={t("settings.saveToken")}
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
                              label={busy ? t("settings.waitingBrowserAuth") : t("settings.browserAuth")}
                              size="sm"
                              variant="default"
                              disabled={busy}
                              onPress={() => void authorizeTrackerWithBrowser(id)}
                            />
                            {busy ? (
                              <Button
                                label={t("settings.cancelWaiting")}
                                size="sm"
                                variant="outline"
                                onPress={() => cancelTrackerAuthorization()}
                              />
                            ) : null}
                            {connected || trackerExpired(id) ? (
                              <Button
                                label={t("settings.disconnect")}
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
