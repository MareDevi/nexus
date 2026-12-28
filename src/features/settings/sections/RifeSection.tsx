import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Switch, toast } from "nsh-shadcn";
import { playbackShaders } from "../../player/preferences";
import { resolveActiveShaderPreset } from "../../player/shaders";
import {
  prewarmRifeEngine,
  refreshRifeCapabilities,
  rifeCapabilities,
  rifePrefs,
  rifePrewarming,
  shouldWarnRifeHeavyShader,
  updateRifePrefs,
} from "../../player/rife";

export function RifeSection() {
  if (!rifeCapabilities()) {
    queueMicrotask(() => {
      if (!rifeCapabilities()) refreshRifeCapabilities();
    });
  }

  const caps = () =>
    rifeCapabilities() ?? {
      mpvVapourSynthSupported: false,
      vsrifeAvailable: false,
      trtAvailable: false,
      trtCacheDir: "",
      trtCachedEngines: 0,
    };

  const canEnable = () => caps().mpvVapourSynthSupported && caps().vsrifeAvailable;
  const heavyWarn = () => {
    const activeShaders = resolveActiveShaderPreset(playbackShaders()).shaders;
    return shouldWarnRifeHeavyShader(rifePrefs().enabled, activeShaders);
  };

  return (
    <View class="gap-6">
      <View class="flex-row items-start justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-foreground font-semibold text-xl">{t("rife.title")}</Text>
          <Text class="text-muted-foreground text-xs">{t("rife.desc")}</Text>
        </View>
        <Button
          label={t("rife.probe")}
          icon="refresh-cw"
          size="sm"
          variant="outline"
          onPress={() => refreshRifeCapabilities()}
        />
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center gap-2 flex-wrap">
          <Badge
            label={caps().mpvVapourSynthSupported ? t("rife.mpvSupported") : t("rife.mpvUnsupported")}
            variant={caps().mpvVapourSynthSupported ? "secondary" : "destructive"}
          />
          <Badge
            label={caps().vsrifeAvailable ? t("rife.pluginReady") : t("rife.pluginMissing")}
            variant={caps().vsrifeAvailable ? "secondary" : "outline"}
          />
          <Badge
            label={caps().trtAvailable ? t("rife.trtReady") : t("rife.trtMissing")}
            variant={caps().trtAvailable ? "secondary" : "outline"}
          />
          {caps().trtCachedEngines > 0 ? (
            <Badge
              label={t("rife.engineCached", { count: caps().trtCachedEngines })}
              variant="secondary"
            />
          ) : null}
        </View>
        <Text class="text-xs text-muted-foreground">{t("rife.copyBackNotice")}</Text>
        {heavyWarn() ? (
          <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
            <Text class="text-xs text-destructive">{t("rife.heavyShaderHint")}</Text>
          </View>
        ) : null}
      </View>

      <View class="border-t border-border/70 pt-5 gap-5">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("rife.title")}</Text>
            <Text class="text-muted-foreground text-xs">
              {rifePrefs().enabled ? t("rife.enabled") : t("rife.disabled")}
            </Text>
          </View>
          <Switch
            checked={rifePrefs().enabled}
            disabled={!canEnable()}
            accessibilityLabel={t("rife.title")}
            onCheckedChange={(e) => updateRifePrefs({ enabled: e.checked })}
          />
        </View>

        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <Text class="text-foreground font-medium text-sm">{t("rife.mode")}</Text>
          <View class="flex-row gap-2">
            {(["2x", "60fps"] as const).map((m) => (
              <Button
                label={m}
                size="sm"
                variant={rifePrefs().mode === m ? "default" : "outline"}
                disabled={!canEnable()}
                onPress={() => updateRifePrefs({ mode: m })}
              />
            ))}
          </View>
        </View>

        <View class="flex-row items-center justify-between gap-4">
          <Text class="text-foreground font-medium text-sm">{t("rife.trtToggle")}</Text>
          <Switch
            checked={rifePrefs().trt}
            disabled={!canEnable() || !caps().trtAvailable}
            accessibilityLabel={t("rife.trtToggle")}
            onCheckedChange={(e) => updateRifePrefs({ trt: e.checked })}
          />
        </View>

        <View class="flex-row items-center justify-between gap-4">
          <Text class="text-foreground font-medium text-sm">{t("rife.bypass4k")}</Text>
          <Switch
            checked={rifePrefs().bypassAbove1080p}
            disabled={!canEnable()}
            accessibilityLabel={t("rife.bypass4k")}
            onCheckedChange={(e) => updateRifePrefs({ bypassAbove1080p: e.checked })}
          />
        </View>

        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("rife.prewarm")}</Text>
          </View>
          <Button
            label={rifePrewarming() ? t("rife.prewarming") : t("rife.prewarm")}
            size="sm"
            variant="outline"
            disabled={!canEnable() || rifePrewarming()}
            onPress={() => {
              void prewarmRifeEngine().then((res) => {
                if (res.ok) {
                  toast(t("rife.prewarmDone"));
                } else if (res.detail && res.detail !== "busy") {
                  toast(t("rife.prewarmFailed", { detail: res.detail }));
                }
              });
            }}
          />
        </View>
      </View>
    </View>
  );
}
