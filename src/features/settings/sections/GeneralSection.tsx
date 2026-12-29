import { reduceMotion, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Switch } from "nsh-shadcn";
import { changeLanguage, language, persistAppConfig } from "../../../lib/config";
import { reduceAppMotion } from "../../../theme/store";

export function GeneralSection() {
  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navGeneral")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.generalDescription")}</Text>
      </View>

      <View class="border-t border-border/70 pt-5 gap-5">
        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("common.language")}</Text>
          </View>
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

        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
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
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <Text class="text-foreground font-semibold text-sm">{t("settings.shortcutsTitle")}</Text>
        <View class="gap-2.5">
          <View class="flex-row items-center justify-between gap-3 py-1">
            <Text class="text-muted-foreground text-xs">{t("settings.shortcutSearch")}</Text>
            <Badge label="Ctrl / Cmd + K" variant="secondary" />
          </View>
          <View class="flex-row items-center justify-between gap-3 py-1">
            <Text class="text-muted-foreground text-xs">{t("settings.shortcutSettings")}</Text>
            <Badge label="Ctrl / Cmd + ," variant="secondary" />
          </View>
          <View class="flex-row items-center justify-between gap-3 py-1">
            <Text class="text-muted-foreground text-xs">{t("settings.shortcutBack")}</Text>
            <Badge label="Esc" variant="secondary" />
          </View>
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <Text class="text-foreground font-semibold text-sm">{t("settings.aboutTitle")}</Text>
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between gap-3 py-1 flex-wrap">
            <Text class="text-foreground text-xs font-medium">{t("danmaku.attributionService")}</Text>
            <Badge label="www.dandanplay.com" variant="secondary" />
          </View>
          <Text class="text-muted-foreground text-xs">{t("danmaku.attributionAbout")}</Text>
        </View>
      </View>
    </View>
  );
}
