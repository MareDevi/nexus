import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Slider, Switch } from "nsh-shadcn";
import { persistAppConfig } from "../../../lib/config";
import {
  HWDEC_OPTIONS,
  MAX_PLAYBACK_CACHE_MAX_MB,
  MIN_PLAYBACK_CACHE_MAX_MB,
  PLAYBACK_CACHE_PRESETS_MB,
  playbackAutoPlayNext,
  playbackAutoSkipIntro,
  playbackCacheMaxMb,
  playbackCountdownSeconds,
  playbackHwdec,
  playbackNoticeSeconds,
  playbackSeparateWindow,
  playbackSkipIntroEnabled,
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
  function handleHwdec(mode: HwdecMode) {
    playbackHwdec.set(mode);
    persistAppConfig();
  }

  function handleCacheMaxMb(mb: number) {
    playbackCacheMaxMb.set(mb);
    persistAppConfig();
  }

  function handleVersionMode(mode: VersionSelectionMode) {
    playbackVersionMode.set(mode);
    persistAppConfig();
  }

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navPlaybackBehavior")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.playbackBehaviorDescription")}</Text>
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
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("settings.cacheMaxMb")}</Text>
            <Text class="text-muted-foreground text-xs">{t("settings.cacheMaxMbHint")}</Text>
          </View>
          <Text class="text-foreground font-medium text-xs tabular-nums shrink-0">
            {t("settings.cacheMaxMbValue", { size: playbackCacheMaxMb() })}
          </Text>
        </View>
        <View class="flex-row flex-wrap gap-2">
          {PLAYBACK_CACHE_PRESETS_MB.map((mb) => (
            <Button
              label={`${mb} MB`}
              size="sm"
              variant={playbackCacheMaxMb() === mb ? "default" : "outline"}
              onPress={() => handleCacheMaxMb(mb)}
            />
          ))}
        </View>
        <Slider
          min={MIN_PLAYBACK_CACHE_MAX_MB}
          max={MAX_PLAYBACK_CACHE_MAX_MB}
          step={32}
          accessibilityLabel={t("settings.cacheMaxMb")}
          value={[playbackCacheMaxMb()]}
          onValueChange={(e) => playbackCacheMaxMb.set(e.value[0])}
          onValueCommit={() => persistAppConfig()}
        />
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
          <View class="gap-3 border-l-2 border-border pl-4 py-1">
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
    </View>
  );
}
