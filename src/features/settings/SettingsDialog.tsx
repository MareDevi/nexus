import { MotionDialog } from "../../components/MotionDialog";
import { contentMotion, dialogPanelMotion, transition } from "../../theme/motion";
import { uiLayout } from "../../theme/layout";
import { t } from "nsh/i18n";
import { Clipboard, reduceMotion, Scroll, Text, View, signal, windowSize } from "nsh";
import {
  Badge,
  Button,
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
import type { EmbyServerConfig } from "../../lib/emby/types";
import {
  activeHiddenHomeLibraryIds,
  changeLanguage,
  language,
  persistAppConfig,
  setHomeLibraryVisible,
  showAllHomeLibraries,
} from "../../lib/config";
import { collections } from "../media/catalog";
import { homeShelves, loadHomeFeed } from "../media/store";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { ShaderSettingsSection } from "./ShaderSettingsSection";
import { ServerCardList } from "../servers/ServerCardList";

export type SettingsSection = "appearance" | "playback" | "servers" | "trackers" | "diagnostics";

export interface SettingsDialogProps {
  open: boolean;
  initialSection?: SettingsSection;
  onOpenChange: (open: boolean) => void;
  onAddServer: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onServerSwitched: () => void;
  onDisconnected: () => void;
}

export function SettingsDialog(props: SettingsDialogProps) {
  const section = signal<SettingsSection>(props.initialSection ?? "appearance");
  const contentScrolled = signal<boolean>(false);
  const sectionMotion = contentMotion(section);
  const panelMotion = dialogPanelMotion(() => props.open);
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

  function selectSection(next: SettingsSection) {
    section.set(next);
    contentScrolled.set(false);
  }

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

  const modalHeight = () => {
    const cfg = uiLayout.settingsModal;
    const winH = windowSize().height;
    const maxSafe = Math.max(0, winH - cfg.verticalMargin);
    const avail = Math.round(winH * cfg.maxHeightRatio);
    return Math.min(cfg.maxHeight, avail, maxSafe);
  };

  return (
    <MotionDialog
      open={props.open}
      label={t("common.appSettings")}
      onOpenChange={props.onOpenChange}
    >
      <View
        class="w-full rounded-lg border border-border bg-background text-foreground shadow-xl overflow-hidden flex-col"
        style={{
          ...panelMotion.style(),
          maxWidth: uiLayout.settingsModal.maxWidth,
          height: modalHeight(),
          pointerEvents: "auto",
        }}
      >
        {/* Pinned modal header (Tip 026: header stays pinned; divider appears on scroll) */}
        <View
          class={
            contentScrolled()
              ? "flex-row items-center justify-between px-5 py-3.5 border-b border-border shrink-0"
              : "flex-row items-center justify-between px-5 py-3.5 border-b border-border/50 shrink-0"
          }
          style={transition("border-color")}
        >
          <View class="flex-row items-center gap-2.5 min-w-0">
            <Text class="text-foreground font-semibold text-base">{t("common.appSettings")}</Text>
            {activeServer() ? <Badge label={activeServer()!.name} variant="secondary" /> : null}
          </View>
          <Button
            style={transition()}
            icon="x"
            size="icon-sm"
            variant="ghost"
            accessibilityLabel={t("common.close")}
            onPress={() => props.onOpenChange(false)}
          />
        </View>

        {/* Two-column body: independent scroll sidebar + borderless content pane (Tip 033) */}
        <View class="flex-1 flex-row min-h-0">
          <Scroll
            class="border-r border-border/60 shrink-0"
            style={{ width: uiLayout.settingsModal.sidebarWidth }}
            smoothWheel
          >
            <View class="p-3 gap-1">
            <Button
              label={t("common.appearance")}
              icon="settings-2"
              style={transition()}
              variant={section() === "appearance" ? "secondary" : "ghost"}
              size="sm"
              onPress={() => selectSection("appearance")}
            />
            <Button
              label={t("common.playback")}
              icon="audio-waveform"
              style={transition()}
              variant={section() === "playback" ? "secondary" : "ghost"}
              size="sm"
              onPress={() => selectSection("playback")}
            />
            <Button
              label={t("common.servers")}
              icon="cloud"
              style={transition()}
              variant={section() === "servers" ? "secondary" : "ghost"}
              size="sm"
              onPress={() => selectSection("servers")}
            />
            <Button
              label={t("common.trackers")}
              icon="bookmark"
              style={transition()}
              variant={section() === "trackers" ? "secondary" : "ghost"}
              size="sm"
              onPress={() => selectSection("trackers")}
            />
            <Separator />
            <Button
              label={t("common.diagnostics")}
              icon="file-text"
              style={transition()}
              variant={section() === "diagnostics" ? "secondary" : "ghost"}
              size="sm"
              onPress={() => selectSection("diagnostics")}
            />
            </View>
          </Scroll>

          <Scroll
            class="flex-1 min-w-0"
            contentStyle={{ width: "100%", padding: uiLayout.settingsModal.padding }}
            smoothWheel
            onScroll={(e) => contentScrolled.set(e.offset.y > 4)}
          >
            <View class="gap-5" style={sectionMotion}>
              {section() === "appearance" ? (
                <View class="gap-5">
                  <View class="gap-1">
                    <Text class="text-foreground font-semibold text-base">{t("common.colors")}</Text>
                    <Text class="text-muted-foreground text-xs">
                      {t("common.scheme", {
                        name: themePresetName(findThemePreset(activePresetId(), allThemePresets())),
                        radius: activeRadiusPx(),
                        mode:
                          appearanceMode() === "dark"
                            ? t("common.dark")
                            : appearanceMode() === "light"
                              ? t("common.light")
                              : t("common.system"),
                      })}
                    </Text>
                  </View>

                  <View class="flex-row items-center justify-between flex-wrap gap-2">
                    <Text class="text-foreground font-medium text-sm">{t("common.language")}</Text>
                    <View class="flex-row gap-2">
                      {([null, "zh-CN", "en"] as const).map((value) => (
                        <Button
                          label={value === null ? t("common.system") : value === "en" ? "English" : "简体中文"}
                          size="sm"
                          variant={language() === value ? "default" : "outline"}
                          onPress={() => changeLanguage(value)}
                        />
                      ))}
                    </View>
                  </View>

                  <Separator />

                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("common.reduceMotion")}</Text>
                      <Text class="text-muted-foreground text-xs">
                        {reduceMotion() ? t("common.systemMotion") : t("common.motionHint")}
                      </Text>
                    </View>
                    <Switch
                      checked={reduceMotion() || reduceAppMotion()}
                      disabled={reduceMotion()}
                      accessibilityLabel={t("common.reduceMotion")}
                      onCheckedChange={(e) => {
                        const previous = reduceAppMotion();
                        reduceAppMotion.set(e.checked);
                        if (!persistAppConfig()) reduceAppMotion.set(previous);
                      }}
                    />
                  </View>

                  <Separator />

                  <View class="flex-row items-center justify-between flex-wrap gap-2">
                    <Text class="text-foreground font-medium text-sm">{t("common.mode")}</Text>
                    <View class="flex-row gap-2">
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

                  <View class="gap-2.5">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-foreground font-medium text-sm">{t("settings.colorSchemes")}</Text>
                      <Button
                        label={t("settings.rescanThemes")}
                        icon="refresh-cw"
                        size="sm"
                        variant="outline"
                        onPress={handleReloadCustomThemes}
                      />
                    </View>
                    <View class="flex-row flex-wrap gap-2">
                      {allThemePresets().map((preset) => (
                        <Button
                          label={themePresetName(preset)}
                          variant={activePresetId() === preset.id ? "default" : "outline"}
                          size="sm"
                          onPress={() => handlePreset(preset.id)}
                        />
                      ))}
                    </View>
                    <Text class="text-muted-foreground text-xs">
                      {t("settings.customThemeDir", { path: `${ConfigStore.configDir()}/themes/` })}
                    </Text>
                  </View>

                  <Separator />

                  <View class="gap-2.5">
                    <Text class="text-foreground font-medium text-sm">{t("settings.radiusPresets")}</Text>
                    <View class="flex-row flex-wrap gap-2">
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

                  <View class="flex-row items-center justify-between gap-3">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("settings.playerForceDark")}</Text>
                      <Text class="text-muted-foreground text-xs">{t("settings.playerForceDarkHint")}</Text>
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

                  <Separator />

                  <View class="gap-2.5">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-1 gap-0.5">
                        <Text class="text-foreground font-medium text-sm">{t("library.homeShelvesTitle")}</Text>
                        <Text class="text-muted-foreground text-xs">{t("library.homeShelvesHint")}</Text>
                      </View>
                      {activeHiddenHomeLibraryIds().size > 0 ? (
                        <Button
                          label={t("library.showAllShelves")}
                          variant="outline"
                          size="sm"
                          onPress={() => {
                            showAllHomeLibraries();
                            void loadHomeFeed(true);
                          }}
                        />
                      ) : null}
                    </View>
                    {collections().length === 0 ? (
                      <Text class="text-muted-foreground text-xs">{t("library.homeShelvesEmpty")}</Text>
                    ) : (
                      <View class="gap-2">
                        {collections().map((view) => {
                          const visible = () => !activeHiddenHomeLibraryIds().has(view.id);
                          return (
                            <View class="flex-row items-center justify-between gap-3 py-1">
                              <Text class="text-foreground text-sm flex-1 min-w-0 line-clamp-1">{view.title}</Text>
                              <Switch
                                checked={visible()}
                                size="sm"
                                accessibilityLabel={view.title}
                                onCheckedChange={(e) => {
                                  setHomeLibraryVisible(view.id, e.checked);
                                  if (e.checked && !homeShelves().some((s) => s.view.Id === view.id)) {
                                    void loadHomeFeed(true);
                                  }
                                }}
                              />
                            </View>
                          );
                        })}
                      </View>
                    )}
                  </View>
                </View>
              ) : null}

              {section() === "playback" ? (
                <View class="gap-5">
                  <View class="gap-1">
                    <Text class="text-foreground font-semibold text-base">{t("common.playback")}</Text>
                    <Text class="text-muted-foreground text-xs">{t("settings.playbackDescription")}</Text>
                  </View>

                  <View class="gap-2">
                    <Text class="text-foreground font-medium text-sm">{t("settings.hwdec")}</Text>
                    <View class="flex-row flex-wrap gap-2">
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

                  <View class="flex-row items-center justify-between gap-4">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("settings.autoPlayNext")}</Text>
                      <Text class="text-muted-foreground text-xs">{t("settings.autoPlayNextHint")}</Text>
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
                    <View class="gap-3 rounded-md bg-muted/35 p-3.5">
                      <Text class="text-foreground text-xs tabular-nums">
                        {t("settings.noticeBeforeEnd", { seconds: playbackNoticeSeconds() })}
                      </Text>
                      <Slider
                        min={5}
                        max={180}
                        step={1}
                        accessibilityLabel={t("settings.noticeSecondsLabel")}
                        value={[playbackNoticeSeconds()]}
                        onValueChange={(e) => playbackNoticeSeconds.set(e.value[0])}
                        onValueCommit={() => persistAppConfig()}
                      />
                      <Text class="text-foreground text-xs tabular-nums">
                        {t("settings.playAfterCountdown", { seconds: playbackCountdownSeconds() })}
                      </Text>
                      <Slider
                        min={3}
                        max={30}
                        step={1}
                        accessibilityLabel={t("settings.countdownSecondsLabel")}
                        value={[playbackCountdownSeconds()]}
                        onValueChange={(e) => playbackCountdownSeconds.set(e.value[0])}
                        onValueCommit={() => persistAppConfig()}
                      />
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="text-muted-foreground text-xs flex-1">
                          {playbackNoticeSeconds() > playbackCountdownSeconds()
                            ? t("settings.advanceEarlier", {
                                seconds: playbackNoticeSeconds() - playbackCountdownSeconds(),
                              })
                            : t("settings.advanceAtEnd")}
                        </Text>
                        <Button
                          label={t("settings.restoreAutoPlayDefaults")}
                          size="sm"
                          variant="outline"
                          onPress={() => {
                            playbackNoticeSeconds.set(15);
                            playbackCountdownSeconds.set(10);
                            persistAppConfig();
                          }}
                        />
                      </View>
                    </View>
                  ) : null}

                  <View class="flex-row items-center justify-between gap-4">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("settings.skipIntroPrompt")}</Text>
                      <Text class="text-muted-foreground text-xs">{t("settings.skipIntroPromptHint")}</Text>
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

                  <View class="flex-row items-center justify-between gap-4">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("settings.autoSkipIntro")}</Text>
                      <Text class="text-muted-foreground text-xs">{t("settings.autoSkipIntroHint")}</Text>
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

                  <View class="gap-2">
                    <Text class="text-foreground font-medium text-sm">{t("settings.subFontsDir")}</Text>
                    <Text class="text-muted-foreground text-xs">{t("settings.subFontsDirHint")}</Text>
                    <View class="flex-row items-center gap-2">
                      <View class="flex-1 min-w-0">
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

                  <View class="gap-2">
                    <Text class="text-foreground font-medium text-sm">{t("settings.mpvConfigDir")}</Text>
                    <Text class="text-muted-foreground text-xs">
                      {t("settings.mpvConfigDirHint", { path: ConfigStore.defaultMpvConfigDir() })}
                    </Text>
                    <View class="flex-row items-center gap-2">
                      <View class="flex-1 min-w-0">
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
              ) : null}

              {section() === "servers" ? (
                <View class="gap-4">
                  <View class="flex-row flex-wrap items-center justify-between gap-3">
                    <View class="gap-1 flex-1 min-w-0">
                      <Text class="text-foreground font-semibold text-base">{t("settings.serversTitle")}</Text>
                      <Text class="text-muted-foreground text-xs">{t("settings.serversDescription")}</Text>
                    </View>
                    <View class="flex-row items-center gap-2 shrink-0">
                      <Button
                        style={transition()}
                        label={t("source.add")}
                        icon="plus"
                        variant="default"
                        size="sm"
                        onPress={() => props.onAddServer()}
                      />
                      {activeServer() ? (
                        <Button
                          style={transition()}
                          label={t("settings.disconnectCurrent")}
                          variant="outline"
                          size="sm"
                          onPress={() => {
                            if (disconnectActiveServer()) {
                              props.onOpenChange(false);
                              props.onDisconnected();
                            }
                          }}
                        />
                      ) : null}
                    </View>
                  </View>

                  <Text class="text-muted-foreground text-xs">
                    {t("settings.savedServersCount", { count: savedServers().length })}
                  </Text>

                  <ServerCardList
                    onSwitched={() => {
                      props.onOpenChange(false);
                      props.onServerSwitched();
                    }}
                    onEditServer={(srv) => props.onEditServer(srv)}
                    onAddServer={() => props.onAddServer()}
                    onRemovedActive={() => {
                      props.onOpenChange(false);
                      props.onDisconnected();
                    }}
                  />
                </View>
              ) : null}

              {section() === "trackers" ? (
                <View class="gap-5">
                  <View class="gap-1">
                    <Text class="text-foreground font-semibold text-base">{t("common.trackers")}</Text>
                    <Text class="text-muted-foreground text-xs">{t("settings.trackersDescription")}</Text>
                  </View>

                  <View class="flex-row items-center justify-between gap-4">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-foreground font-medium text-sm">{t("settings.autoSyncOnThreshold")}</Text>
                      <Text class="text-muted-foreground text-xs">
                        {t("settings.autoSyncThresholdHint", { percent: trackerAutoSyncThreshold() })}
                      </Text>
                    </View>
                    <Switch
                      checked={trackerAutoSyncEnabled()}
                      accessibilityLabel={t("settings.autoSyncOnThreshold")}
                      onCheckedChange={(e) => setTrackerAutoSync(e.checked)}
                    />
                  </View>

                  <View class="gap-2">
                    <Text class="text-foreground font-medium text-xs">{t("settings.autoSyncThreshold")}</Text>
                    <View class="flex-row flex-wrap gap-2">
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
                      <View class="border-t border-border pt-4 gap-2">
                        <Text class="text-foreground font-medium text-sm">{t("settings.pendingTrackerRecords")}</Text>
                        <Text class="text-muted-foreground text-xs">
                          {t("settings.pendingTrackerHint", { bindings, retries })}
                        </Text>
                        {confirmDiscard() ? (
                          <View class="gap-2">
                            <Text class="text-foreground text-xs">{t("settings.discardPendingWarning")}</Text>
                            <View class="flex-row gap-2">
                              <Button
                                label={t("common.cancel")}
                                size="sm"
                                variant="outline"
                                onPress={() => confirmDiscard.set(false)}
                              />
                              <Button
                                label={t("settings.confirmDiscard")}
                                size="sm"
                                variant="destructive"
                                onPress={() => {
                                  confirmDiscard.set(false);
                                  discardPendingTrackerData();
                                }}
                              />
                            </View>
                          </View>
                        ) : (
                          <Button
                            label={t("settings.discardPending")}
                            size="sm"
                            variant="outline"
                            onPress={() => confirmDiscard.set(true)}
                          />
                        )}
                      </View>
                    );
                  })()}

                  {trackerRetryQueue().length > 0 ? (
                    <View class="border-t border-border pt-4 flex-row items-center justify-between gap-3">
                      <View class="flex-1 gap-0.5">
                        <Text class="text-foreground font-medium text-sm">
                          {t("settings.retryQueueTitle", { count: trackerRetryQueue().length })}
                        </Text>
                        <Text class="text-muted-foreground text-xs">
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
                      <View class="border-t border-border pt-4 gap-3">
                        <View class="flex-row items-center justify-between gap-3">
                          <View class="flex-row items-center gap-2">
                            <Text class="text-foreground font-semibold text-sm">{adapter.displayName}</Text>
                            <Badge
                              label={
                                connected
                                  ? t("settings.connected")
                                  : trackerExpired(id)
                                    ? t("settings.expiredReauthorize")
                                    : t("settings.unauthorized")
                              }
                              variant={connected ? "default" : "secondary"}
                            />
                          </View>
                          <View class="flex-row items-center gap-2">
                            <Text class="text-muted-foreground text-xs">{t("settings.autoSync")}</Text>
                            <Switch
                              checked={cfg.enabled}
                              accessibilityLabel={t("settings.enableAutoSyncLabel", { name: adapter.displayName })}
                              onCheckedChange={(e) => updateTrackerAccountConfig(id, { enabled: e.checked })}
                            />
                          </View>
                        </View>

                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Text class="text-muted-foreground text-xs">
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

                        <View class="flex-row gap-2.5">
                          <View class="flex-1 min-w-0 gap-1">
                            <Text class="text-muted-foreground text-xs">{t("settings.clientId")}</Text>
                            <Input
                              value={cfg.clientId}
                              placeholder={t("settings.clientIdPlaceholder", { name: adapter.displayName })}
                              onChange={(e) => updateTrackerAccountConfig(id, { clientId: e.value })}
                            />
                          </View>
                          <View class="flex-1 min-w-0 gap-1">
                            <Text class="text-muted-foreground text-xs">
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

                        <View class="flex-row gap-2.5 items-end">
                          <View class="flex-1 min-w-0 gap-1">
                            <Text class="text-muted-foreground text-xs">{t("settings.manualTokenHint")}</Text>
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

                        <View class="flex-row gap-2 flex-wrap">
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
              ) : null}

              {section() === "diagnostics" ? <DiagnosticsPanel /> : null}
            </View>
          </Scroll>
        </View>
      </View>
    </MotionDialog>
  );
}
