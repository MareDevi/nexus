import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Switch, toast } from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import { persistAppConfig } from "../../../lib/config";
import { uiLayout } from "../../../theme/layout";
import {
  RADIUS_PRESETS,
  findThemePreset,
  themePresetName,
  type AppearanceMode,
  type RadiusPresetPx,
} from "../../../theme/presets";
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
} from "../../../theme/store";

export function AppearanceSection() {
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

  const dotSize = uiLayout.settingsPage.swatchDotSize;

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navAppearance")}</Text>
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

      <View class="border-t border-border/70 pt-5 gap-5">
        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("common.mode")}</Text>
            <Text class="text-muted-foreground text-xs">{t("settings.appearanceDescription")}</Text>
          </View>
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

        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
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
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="gap-0.5">
            <Text class="text-foreground font-semibold text-sm">{t("settings.colorSchemes")}</Text>
            <Text class="text-muted-foreground text-xs">
              {t("settings.customThemeDir", { path: `${ConfigStore.configDir()}/themes/` })}
            </Text>
          </View>
          <Button
            label={t("settings.rescanThemes")}
            icon="refresh-cw"
            size="sm"
            variant="outline"
            onPress={handleReloadCustomThemes}
          />
        </View>

        <View class="flex-row flex-wrap gap-2.5">
          {allThemePresets().map((preset) => {
            const active = activePresetId() === preset.id;
            return (
              <View
                focusable
                onPress={() => handlePreset(preset.id)}
                class={
                  active
                    ? "flex-row items-center gap-2.5 px-3 py-2.5 rounded-md border border-foreground bg-card"
                    : "flex-row items-center gap-2.5 px-3 py-2.5 rounded-md border border-border hover:bg-accent/40"
                }
              >
                <View
                  class="rounded-sm border border-border"
                  style={{
                    width: dotSize,
                    height: dotSize,
                    backgroundColor: preset.swatches[2],
                  }}
                />
                <View class="gap-0.5">
                  <Text class="text-foreground text-xs font-medium">{themePresetName(preset)}</Text>
                </View>
              </View>
            );
          })}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <Text class="text-foreground font-semibold text-sm">{t("settings.radiusPresets")}</Text>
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
      </View>
    </View>
  );
}
