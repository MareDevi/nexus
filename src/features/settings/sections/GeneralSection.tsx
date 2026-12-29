import { reduceMotion, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Switch } from "nsh-shadcn";
import { changeLanguage, language, persistAppConfig } from "../../../lib/config";
import { reduceAppMotion } from "../../../theme/store";

export function GeneralSection() {
  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navLanguageMotion")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.subDescLanguageMotion")}</Text>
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
    </View>
  );
}
