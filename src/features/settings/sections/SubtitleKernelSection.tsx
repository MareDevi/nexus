import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Input, toast } from "nsh-shadcn";
import { ConfigStore } from "nexus-native";
import { persistAppConfig } from "../../../lib/config";
import { playbackMpvConfigDir, playbackSubFontsDir } from "../../player/preferences";

export function SubtitleKernelSection() {
  const pickingDir = signal<"mpv" | "fonts" | null>(null);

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
        <Text class="text-foreground font-semibold text-xl">{t("settings.navSubtitleKernel")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.subtitleKernelDescription")}</Text>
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

        <View class="gap-2 border-t border-border/70 pt-5">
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
    </View>
  );
}
