import { appInfo, effect, openUrl, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { checkForUpdate, downloadUpdate, installAndRestart, installOnQuit, type AppUpdate } from "nsh/updater";
import { Button, Switch, toast } from "nsh-shadcn";
import { DeviceInfo, StateStore } from "nexus-native";
import { playerCurrentItem, playerLoading } from "../player/store";

const automatic = signal(true);
const available = signal<AppUpdate | null>(null);
const phase = signal<"idle" | "checking" | "downloading" | "ready" | "installing" | "scheduled" | "manual">("idle");
const progress = signal("");
const playing = () => !!playerCurrentItem() || playerLoading();
const enabled = () => DeviceInfo.platform() === "windows" && !appInfo().development && !!appInfo().version;

async function check(quiet: boolean) {
  if (phase() !== "idle" || available() || playing() || !enabled()) return;
  phase.set("checking");
  try {
    const update = await checkForUpdate();
    available.set(update);
    if (update && !playing()) toast(t("updates.found", { version: update.version }));
    if (!update && !quiet) toast(t("updates.current"));
  } catch {
    if (!quiet) toast(t("updates.failed"));
  } finally {
    phase.set("idle");
  }
}

export function watchWindowsUpdates() {
  if (!enabled()) return;
  automatic.set(StateStore.getSetting("global", "updates.auto") !== "false");
  effect(() => {
    if (!automatic() || playing()) return;
    const tick = () => {
      const day = new Date().toDateString();
      if (StateStore.getSetting("global", "updates.day") === JSON.stringify(day) || phase() !== "idle" || available() || playing()) return;
      StateStore.setSetting("global", "updates.day", JSON.stringify(day));
      void check(true);
    };
    const timer = setTimeout(tick, 15000);
    const interval = setInterval(tick, 3600000);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  });
}

async function apply(action: "download" | "restart" | "quit") {
  if (playing() || phase() !== (action === "download" ? "idle" : "ready")) return;
  if (!available()?.canInstall || !DeviceInfo.portableUpdateReady()) {
    phase.set("manual");
    return;
  }
  try {
    if (action === "download") {
      phase.set("downloading");
      progress.set("…");
      await downloadUpdate(({ received, total }) => {
        progress.set(total ? Math.floor(received * 100 / total) + "%" : Math.floor(received / 1024) + " KiB");
      });
      phase.set("ready");
    } else {
      phase.set("installing");
      if (action === "quit") await installOnQuit();
      else await installAndRestart();
      phase.set("scheduled");
    }
  } catch {
    phase.set("idle");
    available.set(null);
    toast(t("updates.failed"));
  }
}

export function WindowsUpdate() {
  if (!enabled()) return null;
  return (
    <View class="border-t border-border/70 pt-5 gap-3">
      <View class="flex-row items-center justify-between gap-4">
        <Text class="text-sm">{t("updates.auto")}</Text>
        <Switch size="sm" checked={automatic()} accessibilityLabel={t("updates.auto")}
          onCheckedChange={({ checked }) => {
            if (StateStore.setSetting("global", "updates.auto", JSON.stringify(checked))) automatic.set(checked);
            else toast(t("config.saveFailed"));
          }} />
      </View>
      {available() ? <Text class="text-sm">{t("updates.found", { version: available()!.version })}</Text> : null}
      {available()?.notes ? <Text class="text-muted-foreground text-xs">{available()?.notes}</Text> : null}
      {phase() === "scheduled" ? <Text>{t("updates.scheduled")}</Text>
        : phase() === "downloading" ? <Text>{progress()}</Text>
        : playing() ? <Text>{t("updates.busy")}</Text>
        : phase() === "manual" || available()?.canInstall === false ? (
          <View class="gap-2">
            <Text>{t("updates.manual")}</Text>
            <Button label={t("updates.release")} onPress={() => void openUrl("https://github.com/MareDevi/nexus/releases")} />
          </View>
        ) : phase() === "ready" ? (
          <View class="flex-row gap-2">
            <Button label={t("updates.restart")} onPress={() => void apply("restart")} />
            <Button variant="outline" label={t("updates.quit")} onPress={() => void apply("quit")} />
          </View>
        ) : <Button disabled={phase() !== "idle"} label={available() ? t("updates.download") : t("updates.check")}
          onPress={() => available() ? void apply("download") : void check(false)} />}
    </View>
  );
}
