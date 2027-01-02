import { WindowsUpdate } from "../WindowsUpdate";
import { appInfo, Clipboard, openUrl, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, toast } from "nsh-shadcn";
import { DeviceInfo } from "nexus-native";
import { MpvInfo } from "nexus-mpv";
import { NexusBrand } from "../../../components/NexusBrand";

const REPO_URL = "https://github.com/MareDevi/nexus";
const LICENSE_URL = "https://github.com/MareDevi/nexus/blob/main/LICENSE";

export function AboutSection() {
  const info = appInfo();
  const appName = info.name ?? "Nexus";
  const version = info.version ?? "1.0.0";
  const build = info.build ?? 1;
  const platform = DeviceInfo.platform();
  const arch = DeviceInfo.arch();
  const buildMode = info.development ? "Development" : "Release";
  const mpvVersion = MpvInfo.apiVersion();

  const envLines = [
    `${appName} v${version} (build ${build})`,
    `Platform: ${platform} (${arch})`,
    `mpv: ${mpvVersion}`,
    `Build: ${buildMode}`,
  ];

  async function handleCopyEnv() {
    try {
      const result = await Clipboard.writeText(envLines.join("\n"));
      if (result === "failed") {
        toast(t("settings.aboutCopyFailed"));
      } else {
        toast(t("settings.aboutCopied"));
      }
    } catch {
      toast(t("settings.aboutCopyFailed"));
    }
  }

  return (
    <View class="gap-6">
      <View class="flex-row items-center gap-4">
        <NexusBrand showName={false} />
        <View class="gap-0.5">
          <Text class="text-foreground font-semibold text-xl">{appName}</Text>
          <Text class="text-muted-foreground text-xs font-mono">
            {`v${version} (build ${build}) · ${buildMode}`}
          </Text>
        </View>
      </View>

      <WindowsUpdate />

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between gap-3">
          <Text class="text-foreground font-medium text-sm">{t("settings.aboutEnvTitle")}</Text>
          <Button
            label={t("settings.aboutCopyEnv")}
            icon="copy"
            size="sm"
            variant="outline"
            onPress={() => void handleCopyEnv()}
          />
        </View>

        <View class="gap-0.5">
          <View class="flex-row items-center justify-between py-2 border-b border-border/50">
            <Text class="text-muted-foreground text-xs">{t("settings.aboutVersionLabel")}</Text>
            <Text class="text-foreground text-xs font-mono">{`v${version} (${build})`}</Text>
          </View>
          <View class="flex-row items-center justify-between py-2 border-b border-border/50">
            <Text class="text-muted-foreground text-xs">{t("settings.aboutPlatformLabel")}</Text>
            <Text class="text-foreground text-xs font-mono">{`${platform} / ${arch}`}</Text>
          </View>
          <View class="flex-row items-center justify-between py-2 border-b border-border/50">
            <Text class="text-muted-foreground text-xs">{t("settings.aboutMpvLabel")}</Text>
            <Text class="text-foreground text-xs font-mono">{mpvVersion}</Text>
          </View>
          <View class="flex-row items-center justify-between py-2">
            <Text class="text-muted-foreground text-xs">{t("settings.aboutBuildModeLabel")}</Text>
            <Text class="text-foreground text-xs font-mono">{buildMode}</Text>
          </View>
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <Text class="text-foreground font-medium text-sm">{t("settings.aboutLinksTitle")}</Text>
        <View class="flex-row items-center gap-2.5 flex-wrap">
          <Button
            label={t("settings.aboutRepo")}
            icon="external-link"
            size="sm"
            variant="outline"
            onPress={() => void openUrl(REPO_URL)}
          />
          <Button
            label={t("settings.aboutLicense")}
            icon="external-link"
            size="sm"
            variant="outline"
            onPress={() => void openUrl(LICENSE_URL)}
          />
        </View>
      </View>
    </View>
  );
}
