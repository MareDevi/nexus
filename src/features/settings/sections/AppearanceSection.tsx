import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Switch, toast } from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import { persistAppConfig } from "../../../lib/config";
import { uiLayout } from "../../../theme/layout";
import {
  findThemePreset,
  themePresetToneName,
  type AppearanceMode,
  type ThemePreset,
} from "../../../theme/presets";
import {
  activeDarkPaletteId,
  activeLightPaletteId,
  allThemePresets,
  appearanceMode,
  loadCustomThemesFromJsonList,
  playerForceDark,
  setAppearancePreference,
  setDarkPalettePreference,
  setLightPalettePreference,
} from "../../../theme/store";

function PaletteColumn(props: {
  title: string;
  subtitle: string;
  tone: "light" | "dark";
  presets: readonly ThemePreset[];
  activeId: string;
  onSelect: (presetId: string) => void;
}) {
  const dotSize = uiLayout.settingsPage.swatchDotSize;

  return (
    <View class="flex-1 min-w-0 gap-2.5">
      <View class="flex-row items-baseline justify-between gap-2">
        <Text class="text-foreground font-medium text-xs">{props.title}</Text>
        <Text class="text-muted-foreground text-xs">{props.subtitle}</Text>
      </View>

      <View class="gap-1.5">
        {props.presets.map((preset) => {
          const active = props.activeId === preset.id;
          const vars = props.tone === "light" ? preset.cssVars.light : preset.cssVars.dark;
          return (
            <View
              focusable
              onPress={() => props.onSelect(preset.id)}
              class={
                active
                  ? "flex-row items-center justify-between gap-2.5 px-3 py-2 rounded-md border border-foreground bg-muted/50"
                  : "flex-row items-center justify-between gap-2.5 px-3 py-2 rounded-md border border-border/70 hover:bg-accent/40"
              }
            >
              <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                <View class="flex-row items-center gap-1 shrink-0">
                  <View
                    class="rounded-xs border border-border/80"
                    style={{ width: dotSize, height: dotSize, backgroundColor: vars.background }}
                  />
                  <View
                    class="rounded-xs border border-border/80"
                    style={{ width: dotSize, height: dotSize, backgroundColor: vars.card }}
                  />
                  <View
                    class="rounded-xs border border-border/80"
                    style={{ width: dotSize, height: dotSize, backgroundColor: vars.primary }}
                  />
                </View>
                <Text class="text-foreground text-xs font-medium line-clamp-1">
                  {themePresetToneName(preset, props.tone)}
                </Text>
              </View>
              {active ? (
                <Text class="text-foreground text-xs font-semibold shrink-0">✓</Text>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

export function AppearanceSection() {
  function handleAppearance(mode: AppearanceMode) {
    setAppearancePreference(mode);
    persistAppConfig();
  }

  function handleLightPalette(presetId: string) {
    setLightPalettePreference(presetId);
    persistAppConfig();
  }

  function handleDarkPalette(presetId: string) {
    setDarkPalettePreference(presetId);
    persistAppConfig();
  }

  function handleReloadCustomThemes() {
    const count = loadCustomThemesFromJsonList(ConfigStore.listCustomThemes());
    toast(count > 0 ? t("settings.customThemesLoaded", { count }) : t("settings.customThemesEmpty"));
  }

  const presets = () => allThemePresets();
  const lightName = () => themePresetToneName(findThemePreset(activeLightPaletteId(), presets()), "light");
  const darkName = () => themePresetToneName(findThemePreset(activeDarkPaletteId(), presets()), "dark");

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navThemeColors")}</Text>
        <Text class="text-muted-foreground text-xs">
          {t("settings.themeColorsSummary", {
            mode:
              appearanceMode() === "dark"
                ? t("common.dark")
                : appearanceMode() === "light"
                  ? t("common.light")
                  : t("common.system"),
            light: lightName(),
            dark: darkName(),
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

      <View class="border-t border-border/70 pt-5 gap-4">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="gap-0.5 flex-1 min-w-0">
            <Text class="text-foreground font-semibold text-sm">{t("settings.dualPalettesTitle")}</Text>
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

        <View class="flex-row gap-5">
          <PaletteColumn
            title={t("settings.lightPaletteTitle")}
            subtitle={t("settings.lightPaletteHint")}
            tone="light"
            presets={presets().filter((p) => p.supportsLight !== false)}
            activeId={activeLightPaletteId()}
            onSelect={handleLightPalette}
          />
          <PaletteColumn
            title={t("settings.darkPaletteTitle")}
            subtitle={t("settings.darkPaletteHint")}
            tone="dark"
            presets={presets().filter((p) => p.supportsDark !== false)}
            activeId={activeDarkPaletteId()}
            onSelect={handleDarkPalette}
          />
        </View>
      </View>
    </View>
  );
}
