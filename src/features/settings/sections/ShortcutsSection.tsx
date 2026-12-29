import { Text, View } from "nsh";
import { t } from "nsh/i18n";

const SHORTCUT_ROWS = [
  { labelKey: "settings.shortcutSearch", keys: "Ctrl / Cmd + K" },
  { labelKey: "settings.shortcutSettings", keys: "Ctrl / Cmd + ," },
  { labelKey: "settings.shortcutBack", keys: "Esc" },
] as const;

export function ShortcutsSection() {
  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.shortcutsTitle")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.shortcutsDescription")}</Text>
      </View>

      <View class="border-t border-border/70 pt-3">
        {SHORTCUT_ROWS.map((row) => (
          <View class="flex-row items-center justify-between gap-4 py-3 border-b border-border/50">
            <Text class="text-foreground text-sm">{t(row.labelKey)}</Text>
            <Text class="text-muted-foreground text-xs font-mono">{row.keys}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
