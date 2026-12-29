import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Input, Slider, Switch, toast } from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import { persistAppConfig } from "../../../lib/config";
import {
  clearDanmakuCredentials,
  DEFAULT_DANMAKU_API_HOST,
  getDanmakuApiHosts,
  getDanmakuCredentialStatus,
  setDanmakuApiHosts,
  setDanmakuCredentials,
  type DanmakuCredentialStatus,
} from "../../player/danmaku/dandanplay";
import { clearDanmakuContentCache } from "../../player/danmaku/store";
import {
  HWDEC_OPTIONS,
  playbackAutoPlayNext,
  playbackAutoSkipIntro,
  playbackCountdownSeconds,
  playbackHwdec,
  playbackMpvConfigDir,
  playbackNoticeSeconds,
  playbackSeparateWindow,
  playbackSkipIntroEnabled,
  playbackSubFontsDir,
  playbackVersionMode,
  type HwdecMode,
} from "../../player/preferences";
import type { VersionSelectionMode } from "../../detail/versionDecision";

const VERSION_MODE_OPTIONS: ReadonlyArray<{
  value: VersionSelectionMode;
  labelKey:
    | "settings.versionModeBalanced"
    | "settings.versionModeQuality"
    | "settings.versionModeAudio"
    | "settings.versionModeAsk";
}> = [
  { value: "balanced", labelKey: "settings.versionModeBalanced" },
  { value: "quality", labelKey: "settings.versionModeQuality" },
  { value: "audio", labelKey: "settings.versionModeAudio" },
  { value: "ask", labelKey: "settings.versionModeAsk" },
];

export function PlaybackSection() {
  const pickingDir = signal<"mpv" | "fonts" | null>(null);
  const danmakuCredStatus = signal<DanmakuCredentialStatus>(getDanmakuCredentialStatus());
  const danmakuAppIdDraft = signal<string>("");
  const danmakuAppSecretDraft = signal<string>("");
  const danmakuCredError = signal<string | null>(null);
  const danmakuApiHosts = signal<string[]>(getDanmakuApiHosts());
  const danmakuApiHostDraft = signal<string>("");
  const danmakuApiHostsError = signal<string | null>(null);

  function commitDanmakuApiHosts(nextHosts: string[], resetToast = false) {
    const res = setDanmakuApiHosts(nextHosts);
    if (!res.ok) {
      const msg = t("danmaku.apiHostsSaveFailed");
      danmakuApiHostsError.set(msg);
      toast(msg);
      return false;
    }
    danmakuApiHosts.set(res.hosts);
    danmakuApiHostsError.set(null);
    clearDanmakuContentCache();
    toast(resetToast ? t("danmaku.apiHostsResetToast") : t("danmaku.apiHostsSavedToast"));
    return true;
  }

  function handleAddDanmakuApiHost() {
    const draft = danmakuApiHostDraft().trim();
    if (draft && commitDanmakuApiHosts([...danmakuApiHosts(), draft])) {
      danmakuApiHostDraft.set("");
    }
  }

  function handleMoveDanmakuApiHostUp(index: number) {
    if (index <= 0) return;
    const list = [...danmakuApiHosts()];
    const item = list[index];
    if (!item) return;
    list.splice(index, 1);
    list.splice(index - 1, 0, item);
    commitDanmakuApiHosts(list);
  }

  function handleRemoveDanmakuApiHost(index: number) {
    const list = danmakuApiHosts().filter((_, idx) => idx !== index);
    commitDanmakuApiHosts(list, list.length === 0);
  }

  function handleResetDanmakuApiHosts() {
    commitDanmakuApiHosts([], true);
  }

  function handleSaveDanmakuCredentials() {
    const appId = danmakuAppIdDraft().trim();
    const appSecret = danmakuAppSecretDraft().trim();
    if (!appId || !appSecret) return;
    const res = setDanmakuCredentials(appId, appSecret);
    if (res.ok) {
      danmakuAppIdDraft.set("");
      danmakuAppSecretDraft.set("");
      danmakuCredError.set(null);
      danmakuCredStatus.set(getDanmakuCredentialStatus());
      clearDanmakuContentCache();
      toast(
        res.usesFallback
          ? t("danmaku.credSavedFallbackToast")
          : t("danmaku.credSavedToast"),
      );
    } else {
      const msg = res.error || t("danmaku.credSaveFailed");
      danmakuCredError.set(msg);
      toast(msg);
    }
  }

  function handleClearDanmakuCredentials() {
    if (clearDanmakuCredentials()) {
      danmakuCredError.set(null);
      danmakuCredStatus.set(getDanmakuCredentialStatus());
      clearDanmakuContentCache();
      toast(t("danmaku.credClearedToast"));
    } else {
      const msg = t("danmaku.credClearFailed");
      danmakuCredError.set(msg);
      toast(msg);
    }
  }

  function handleHwdec(mode: HwdecMode) {
    playbackHwdec.set(mode);
    persistAppConfig();
  }

  function handleVersionMode(mode: VersionSelectionMode) {
    playbackVersionMode.set(mode);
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
      const selected = await ConfigStore.pickDirectory(
        t("settings.pickSubFontsDirTitle"),
        playbackSubFontsDir(),
      );
      if (selected.trim()) {
        playbackSubFontsDir.set(selected.trim());
        persistAppConfig();
        toast(t("settings.subFontsDirSelected"));
      }
    } finally {
      pickingDir.set(null);
    }
  }

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navPlayback")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.playbackDescription")}</Text>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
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

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="gap-0.5">
          <Text class="text-foreground font-medium text-sm">{t("settings.defaultVersionMode")}</Text>
          <Text class="text-muted-foreground text-xs">{t("settings.defaultVersionModeHint")}</Text>
        </View>
        <View class="flex-row flex-wrap gap-2">
          {VERSION_MODE_OPTIONS.map((opt) => (
            <Button
              label={t(opt.labelKey)}
              size="sm"
              variant={playbackVersionMode() === opt.value ? "default" : "outline"}
              onPress={() => handleVersionMode(opt.value)}
            />
          ))}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-4">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("settings.separateWindow")}</Text>
            <Text class="text-muted-foreground text-xs">{t("settings.separateWindowHint")}</Text>
          </View>
          <Switch
            checked={playbackSeparateWindow()}
            accessibilityLabel={t("settings.separateWindow")}
            onCheckedChange={(e) => {
              playbackSeparateWindow.set(e.checked);
              persistAppConfig();
            }}
          />
        </View>

        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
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
          <View class="gap-3 rounded-md bg-muted/35 p-4">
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
          <View class="flex-1 min-w-0 gap-0.5">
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
          <View class="flex-1 min-w-0 gap-0.5">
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
      </View>

      <View class="border-t border-border/70 pt-5 gap-5">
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
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="gap-1">
          <View class="flex-row items-center gap-2 flex-wrap">
            <Text class="text-foreground font-semibold text-sm">
              {t("danmaku.settingsTitle")}
            </Text>
            {(() => {
              const status = danmakuCredStatus();
              const label =
                status.source === "builtin"
                  ? t("danmaku.credStatusBuiltin")
                  : status.source === "user"
                    ? t("danmaku.credStatusUser", { preview: status.appIdPreview ?? "" })
                    : t("danmaku.credStatusNone");
              const variant =
                status.source === "user"
                  ? "default"
                  : status.source === "builtin"
                    ? "secondary"
                    : "outline";
              return <Badge label={label} variant={variant} />;
            })()}
          </View>
          <Text class="text-muted-foreground text-xs">{t("danmaku.settingsHint")}</Text>
          {danmakuCredStatus().usesFallback ? (
            <Text class="text-destructive text-xs">{t("danmaku.credFallbackWarning")}</Text>
          ) : null}
        </View>

        <View class="flex-row gap-2.5 flex-wrap">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-muted-foreground text-xs">{t("danmaku.appIdLabel")}</Text>
            <Input
              value={danmakuAppIdDraft()}
              placeholder={t("danmaku.appIdPlaceholder")}
              onChange={(e) => danmakuAppIdDraft.set(e.value)}
            />
          </View>
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-muted-foreground text-xs">{t("danmaku.appSecretLabel")}</Text>
            <Input
              value={danmakuAppSecretDraft()}
              type="password"
              placeholder={t("danmaku.appSecretPlaceholder")}
              onChange={(e) => danmakuAppSecretDraft.set(e.value)}
            />
          </View>
        </View>

        {danmakuCredError() ? (
          <Text class="text-destructive text-xs">{danmakuCredError()}</Text>
        ) : null}

        <View class="flex-row items-center gap-2 flex-wrap">
          <Button
            label={t("danmaku.saveCredentials")}
            size="sm"
            variant="outline"
            disabled={!danmakuAppIdDraft().trim() || !danmakuAppSecretDraft().trim()}
            onPress={handleSaveDanmakuCredentials}
          />
          {danmakuCredStatus().source === "user" ? (
            <Button
              label={t("danmaku.clearCredentials")}
              size="sm"
              variant="ghost"
              onPress={handleClearDanmakuCredentials}
            />
          ) : null}
        </View>

        <View class="border-t border-border/70 pt-5 gap-2">
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Text class="text-foreground text-sm font-medium">{t("danmaku.apiHostsTitle")}</Text>
            {!(
              danmakuApiHosts().length === 1 &&
              danmakuApiHosts()[0] === DEFAULT_DANMAKU_API_HOST
            ) ? (
              <Button
                label={t("danmaku.resetApiHosts")}
                size="xs"
                variant="ghost"
                onPress={handleResetDanmakuApiHosts}
              />
            ) : null}
          </View>
          <Text class="text-muted-foreground text-xs">{t("danmaku.apiHostsHint")}</Text>

          <View class="gap-1.5">
            {danmakuApiHosts().map((host, idx) => (
              <View class="flex-row items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5">
                <View class="flex-row items-center gap-2 flex-1 min-w-0">
                  <Text class="text-foreground text-xs truncate">{host}</Text>
                  {idx === 0 ? (
                    <Badge label={t("danmaku.apiHostPrimary")} variant="secondary" />
                  ) : null}
                </View>
                <View class="flex-row items-center gap-1">
                  {idx > 0 ? (
                    <Button
                      label={t("danmaku.apiHostMoveUp")}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleMoveDanmakuApiHostUp(idx)}
                    />
                  ) : null}
                  {danmakuApiHosts().length > 1 || host !== DEFAULT_DANMAKU_API_HOST ? (
                    <Button
                      label={t("danmaku.apiHostRemove")}
                      size="xs"
                      variant="ghost"
                      onPress={() => handleRemoveDanmakuApiHost(idx)}
                    />
                  ) : null}
                </View>
              </View>
            ))}
          </View>

          <View class="flex-row items-center gap-2">
            <View class="flex-1 min-w-0">
              <Input
                value={danmakuApiHostDraft()}
                placeholder={t("danmaku.apiHostPlaceholder")}
                onChange={(e) => danmakuApiHostDraft.set(e.value)}
              />
            </View>
            <Button
              label={t("danmaku.addApiHost")}
              size="sm"
              variant="outline"
              disabled={!danmakuApiHostDraft().trim() || danmakuApiHosts().length >= 10}
              onPress={handleAddDanmakuApiHost}
            />
          </View>

          {danmakuApiHostsError() ? (
            <Text class="text-destructive text-xs">{danmakuApiHostsError()}</Text>
          ) : null}
        </View>

        <Text class="text-muted-foreground text-xs">{t("danmaku.attributionLine")}</Text>
      </View>
    </View>
  );
}
