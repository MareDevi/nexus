import { cleanup, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Input, Switch, toast } from "nsh-shadcn";
import { playbackShaders } from "../../player/preferences";
import { resolveActiveShaderPreset } from "../../player/shaders";
import {
  type InferenceBackend,
  type InterpolationTier,
  type QualityTier,
  type ResolvedBackend,
  backendRequiresCache,
  cancelAiPackInstall,
  clearAiEngineCache,
  effectiveBackend,
  enablePreparedAi,
  isRifePackReady,
  packInstallStatus,
  prewarmRifeEngine,
  prewarmStageLabel,
  prewarmStatus,
  refreshPackInstallStatus,
  refreshPrewarmStatus,
  refreshRifeCapabilities,
  rifeCapabilities,
  rifePrefs,
  rifePrewarming,
  rifeSelfTesting as selfTesting,
  rifeSelfTestResult as selfTestResult,
  rollbackAiPackComponent,
  runAiSelfTest,
  shouldWarnRifeHeavyShader,
  startAiPackInstall,
  uninstallAiPacks,
  updateRifePrefs,
} from "../../player/rife";

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function backendDisplayName(backend: ResolvedBackend): string {
  switch (backend) {
    case "vstrt":
      return "TensorRT FP16 (vstrt)";
    case "vsncnn":
      return "Vulkan NCNN (vsncnn)";
    case "vsov":
      return "OpenVINO (vsov)";
    case "vsort-dml":
      return "DirectML (vsort-dml)";
  }
}

function gpuDisplayName(vendor: string): string {
  switch (vendor) {
    case "nvidia":
      return "NVIDIA";
    case "amd":
      return "AMD";
    case "intel":
      return "Intel";
    default:
      return t("rife.gpuUnknown");
  }
}

export function RifeSection() {
  const showAdvanced = signal(false);

  if (!rifeCapabilities()) {
    queueMicrotask(() => {
      if (!rifeCapabilities()) refreshRifeCapabilities();
      refreshPackInstallStatus();
      refreshPrewarmStatus();
    });
  }

  const pollTimer = setInterval(() => {
    if (rifePrewarming() || prewarmStatus().state === "running") {
      refreshPrewarmStatus();
    }
  }, 500);
  cleanup(() => clearInterval(pollTimer));

  const caps = () =>
    rifeCapabilities() ?? {
      mpvVapourSynthSupported: false,
      gpuVendor: "unknown" as const,
      gpuName: "",
      gpuFingerprint: "",
      runtimeVersion: "",
      recommendedBackend: "vsncnn" as const,
      activeBackend: "vsncnn" as const,
      directMlSupported: false,
      runtimeInstalled: false,
      installedBackends: [],
      liteModelInstalled: false,
      highModelInstalled: false,
      packReady: false,
      requiresCache: false,
      cacheDir: "",
      cachedEngines: 0,
      packsDir: "",
    };

  const activeBackend = () => effectiveBackend(rifePrefs(), caps());
  const supported = () => activeBackend() !== "vsort-dml" || caps().directMlSupported !== false;
  const needsCache = () => backendRequiresCache(activeBackend());
  const packReady = () => isRifePackReady(rifePrefs(), caps());
  const missingCache = () => packReady() && needsCache() && caps().cachedEngines === 0;
  const canUpgradeTrt = () =>
    packReady()
    && caps().gpuVendor === "nvidia"
    && activeBackend() === "vsort-dml"
    && !caps().installedBackends.includes("vstrt");
  const install = (enable: boolean, backendOverride?: ResolvedBackend) => {
    selfTestResult.set(null);
    const res = startAiPackInstall(enable, backendOverride);
    if (!res.ok) toast(t("rife.packInstallFailed", { detail: res.detail }));
  };
  const handleSelfTest = () => {
    if (selfTesting()) return;
    selfTesting.set(true);
    void runAiSelfTest().then((res) => {
      selfTesting.set(false);
      selfTestResult.set(res);
      if (res.ok) {
        toast(t("rife.selfTestPassed", { ms: res.elapsedMs }));
      }
    });
  };
  const installing = () => {
    const st = packInstallStatus().state;
    return st === "downloading" || st === "verifying" || st === "extracting";
  };

  const heavyWarn = () => {
    const activeShaders = resolveActiveShaderPreset(playbackShaders()).shaders;
    return shouldWarnRifeHeavyShader(rifePrefs().tier, activeShaders);
  };

  const tiers: { id: InterpolationTier; label: string; disabled?: boolean }[] = [
    { id: "off", label: t("rife.tierOff") },
    { id: "native-smooth", label: t("rife.tierNative") },
    { id: "ai", label: t("rife.tierAi") },
  ];

  const backends: { id: InferenceBackend; label: string }[] = [
    { id: "auto", label: t("rife.backendAuto") },
    { id: "vstrt", label: "vstrt (TRT)" },
    { id: "vsncnn", label: "vsncnn (Vulkan)" },
    { id: "vsov", label: "vsov (OpenVINO)" },
    { id: "vsort-dml", label: "vsort-dml (DirectML)" },
  ];

  const handlePrecache = () => {
    void prewarmRifeEngine().then((res) => {
      if (res.ok) {
        toast(t("rife.precacheDone"));
      } else if (res.detail && res.detail !== "busy") {
        toast(t("rife.precacheFailed", { detail: res.detail }));
      }
    });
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
          onPress={() => {
            refreshRifeCapabilities();
            refreshPackInstallStatus();
          }}
        />
      </View>

      {/* Top-level 3-state tier selector */}
      <View class="border-t border-border/70 pt-5 gap-4">
        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("rife.tierLabel")}</Text>
            <Text class="text-muted-foreground text-xs">
              {rifePrefs().tier === "off"
                ? t("rife.tierOffDesc")
                : rifePrefs().tier === "native-smooth"
                  ? t("rife.tierNativeDesc")
                  : t("rife.tierAiDesc")}
            </Text>
          </View>
          <View class="flex-row gap-2 flex-wrap">
            {tiers.map((item) => {
              const isDisabled = item.id === "ai" && (!supported() || !caps().mpvVapourSynthSupported || installing() || rifePrewarming() || selfTesting());
              return (
                <Button
                  label={item.id === "ai" && selfTesting() ? t("rife.selfTesting") : item.label}
                  size="sm"
                  variant={rifePrefs().tier === item.id ? "default" : "outline"}
                  disabled={isDisabled}
                  onPress={() => {
                    if (item.id !== "ai") updateRifePrefs({ tier: item.id });
                    else if (!packReady()) install(true);
                    else void enablePreparedAi();
                  }}
                />
              );
            })}
          </View>
        </View>

        {/* Hardware & runtime summary badges */}
        <View class="flex-row items-center gap-2 flex-wrap">
          <Badge
            class="rounded-sm"
            label={t("rife.gpuSummary", {
              gpu: caps().gpuName?.trim() || gpuDisplayName(caps().gpuVendor),
              backend: backendDisplayName(activeBackend()),
            })}
            variant="secondary"
          />
          <Badge
            class="rounded-sm"
            label={packReady() ? t("rife.packReady") : t("rife.packMissing")}
            variant={packReady() ? "secondary" : "outline"}
          />
          {packReady() && needsCache() ? (
            <Badge
              class="rounded-sm"
              label={
                caps().cachedEngines > 0
                  ? t("rife.cacheReady", { count: caps().cachedEngines })
                  : t("rife.cacheMissing")
              }
              variant={caps().cachedEngines > 0 ? "secondary" : "destructive"}
            />
          ) : null}
        </View>

        {/* Host libmpv VapourSynth missing guidance */}
        {!caps().mpvVapourSynthSupported ? (
          <View class="rounded-md border border-border bg-muted/40 px-3 py-2.5 gap-1">
            <Text class="text-xs font-medium text-foreground">{t("rife.mpvUnsupported")}</Text>
            <Text class="text-xs text-muted-foreground">{t("rife.mpvUnsupportedHint")}</Text>
          </View>
        ) : null}

        {!supported() ? <Text class="text-xs text-destructive">{t("rife.directMlUnsupported")}</Text> : null}
        {/* One-click managed AI pack downloader & live progress for upgrades/repairs */}
        {supported() && caps().mpvVapourSynthSupported && (!packReady() || installing()) ? (
          <View class="rounded-md border border-border bg-muted/30 px-3.5 py-3 gap-3">
            <View class="flex-row items-center justify-between gap-3 flex-wrap">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {canUpgradeTrt() && installing()
                    ? t("rife.upgradeTrtTitle")
                    : t("rife.packInstallTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {installing()
                    ? t("rife.packInstallingDetail", {
                        pack: packInstallStatus().currentPack || "manifest",
                        percent: Math.round(packInstallStatus().progress * 100),
                        downloaded: formatBytes(packInstallStatus().downloadedBytes),
                        total: formatBytes(packInstallStatus().totalBytes),
                      })
                    : t("rife.packInstallDesc", {
                        backend: backendDisplayName(activeBackend()),
                      })}
                </Text>
              </View>
              {installing() ? (
                <Button
                  label={t("rife.packCancel")}
                  size="sm"
                  variant="outline"
                  onPress={() => cancelAiPackInstall()}
                />
              ) : (
                <Button
                  label={t("rife.packInstallAction")}
                  icon="download"
                  size="sm"
                  variant="default"
                  onPress={() => install(true)}
                />
              )}
            </View>
            {packInstallStatus().state === "error" && packInstallStatus().error ? (
              <Text class="text-xs text-destructive">
                {t("rife.packInstallFailed", { detail: packInstallStatus().error })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {caps().mpvVapourSynthSupported
        && packReady()
        && !installing()
        && packInstallStatus().state === "error"
        && packInstallStatus().error ? (
          <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
            <Text class="text-xs text-destructive">
              {t("rife.packInstallFailed", { detail: packInstallStatus().error })}
            </Text>
          </View>
        ) : null}

        {/* Prominent pre-cache notice, live progress, and streaming log box for TensorRT */}
        {rifePrewarming() || (needsCache() && packReady() && (missingCache() || prewarmStatus().state === "error")) ? (
          <View class="rounded-md border border-border bg-muted/30 px-3.5 py-3 gap-3">
            <View class="flex-row items-center justify-between gap-3 flex-wrap">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {rifePrewarming() || prewarmStatus().state === "running"
                    ? t("rife.precacheRunningTitle", {
                        secs: prewarmStatus().elapsedSecs,
                      })
                    : prewarmStatus().state === "error"
                      ? t("rife.precacheErrorTitle")
                      : t("rife.precachePromptTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {rifePrewarming() || prewarmStatus().state === "running"
                    ? prewarmStageLabel(prewarmStatus()) || t("rife.precaching")
                    : t("rife.precachePromptDesc", {
                        backend: backendDisplayName(activeBackend()),
                      })}
                </Text>
              </View>
              <Button
                label={rifePrewarming() ? t("rife.precaching") : t("rife.precacheAction")}
                icon="refresh-cw"
                size="sm"
                variant="default"
                disabled={rifePrewarming()}
                onPress={handlePrecache}
              />
            </View>
            {prewarmStatus().state === "error" && prewarmStatus().error ? (
              <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
                <Text class="text-xs text-destructive">
                  {t("rife.precacheFailed", { detail: prewarmStatus().error })}
                </Text>
              </View>
            ) : null}
            {prewarmStatus().logs.length > 0 ? (
              <View class="rounded-md border border-border/70 bg-background/80 px-3 py-2 gap-1">
                <Text class="text-xs font-medium text-muted-foreground">{t("rife.precacheLogTitle")}</Text>
                <Text class="text-xs font-mono text-muted-foreground">
                  {prewarmStatus().logs.slice(-8).join("\n")}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {canUpgradeTrt() && !installing() ? (
          <View class="rounded-md border border-border bg-muted/30 px-3.5 py-3 flex-row items-center justify-between gap-3 flex-wrap">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-foreground">{t("rife.upgradeTrtTitle")}</Text>
              <Text class="text-xs text-muted-foreground">{t("rife.upgradeTrtDesc")}</Text>
            </View>
            <Button
              label={t("rife.upgradeTrtAction")}
              icon="download"
              size="sm"
              variant="outline"
              onPress={() => install(false, "vstrt")}
            />
          </View>
        ) : null}

        {selfTestResult() && !selfTestResult()!.ok ? (
          <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-3 flex-row items-center justify-between gap-3 flex-wrap">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-sm font-medium text-destructive">{t("rife.selfTestFailedTitle")}</Text>
              <Text class="text-xs text-destructive/90">
                {selfTestResult()!.userMessage || selfTestResult()!.rawDetail}
              </Text>
            </View>
            <Button
              label={t("rife.repairPacks")}
              icon="refresh-cw"
              size="sm"
              variant="outline"
              disabled={installing()}
              onPress={() => install(false)}
            />
          </View>
        ) : null}

        {heavyWarn() ? (
          <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
            <Text class="text-xs text-destructive">{t("rife.heavyShaderHint")}</Text>
          </View>
        ) : null}
      </View>

      {/* Collapsible Advanced Settings */}
      <View class="border-t border-border/70 pt-4 gap-4">
        <View class="flex-row items-center justify-between">
          <Text class="text-foreground font-medium text-sm">{t("rife.advancedTitle")}</Text>
          <Button
            label={showAdvanced() ? t("rife.advancedHide") : t("rife.advancedShow")}
            icon={showAdvanced() ? "chevron-up" : "chevron-down"}
            size="sm"
            variant="ghost"
            onPress={() => showAdvanced.set(!showAdvanced())}
          />
        </View>

        {showAdvanced() ? (
          <View class="gap-4 pl-1">
            <View class="flex-row items-center justify-between flex-wrap gap-3">
              <Text class="text-foreground font-medium text-sm">{t("rife.mode")}</Text>
              <View class="flex-row gap-2">
                {(["2x", "60fps"] as const).map((m) => (
                  <Button
                    label={m}
                    size="sm"
                    variant={rifePrefs().mode === m ? "default" : "outline"}
                    onPress={() => updateRifePrefs({ mode: m })}
                  />
                ))}
              </View>
            </View>

            <View class="flex-row items-center justify-between flex-wrap gap-3">
              <Text class="text-foreground font-medium text-sm">{t("rife.quality")}</Text>
              <View class="flex-row gap-2">
                {(
                  [
                    { id: "balanced", label: t("rife.qualityBalanced") },
                    { id: "high", label: t("rife.qualityHigh") },
                  ] as { id: QualityTier; label: string }[]
                ).map((q) => (
                  <Button
                    label={q.label}
                    size="sm"
                    variant={rifePrefs().quality === q.id ? "default" : "outline"}
                    disabled={installing() || rifePrewarming() || selfTesting()}
                    onPress={() => {
                      selfTestResult.set(null);
                      updateRifePrefs({ quality: q.id });
                    }}
                  />
                ))}
              </View>
            </View>

            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-foreground font-medium text-sm">{t("rife.bypass4k")}</Text>
              <Switch
                checked={rifePrefs().bypassAbove1080p}
                accessibilityLabel={t("rife.bypass4k")}
                onCheckedChange={(e) => updateRifePrefs({ bypassAbove1080p: e.checked })}
              />
            </View>

            <View class="gap-2">
              <Text class="text-foreground font-medium text-sm">{t("rife.backendOverride")}</Text>
              <View class="flex-row gap-2 flex-wrap">
                {backends.filter((b) => b.id !== "vsort-dml" || caps().directMlSupported).map((b) => (
                  <Button
                    label={b.label}
                    size="sm"
                    variant={rifePrefs().backend === b.id ? "default" : "outline"}
                    disabled={installing() || rifePrewarming() || selfTesting()}
                    onPress={() => {
                      selfTestResult.set(null);
                      updateRifePrefs({ backend: b.id });
                    }}
                  />
                ))}
              </View>
            </View>

            <View class="gap-1.5">
              <Text class="text-foreground font-medium text-sm">{t("rife.mirrorPrefix")}</Text>
              <Input
                value={rifePrefs().mirrorPrefix}
                placeholder={t("rife.mirrorPlaceholder")}
                onChange={(e) => updateRifePrefs({ mirrorPrefix: e.value })}
              />
            </View>

            <View class="flex-row items-center gap-2 flex-wrap pt-1">
              {packReady() ? (
                <Button
                  label={selfTesting() ? t("rife.selfTesting") : t("rife.selfTestAction")}
                  size="sm"
                  variant="outline"
                  disabled={selfTesting() || installing()}
                  onPress={handleSelfTest}
                />
              ) : null}
              {needsCache() && packReady() ? (
                <Button
                  label={rifePrewarming() ? t("rife.precaching") : t("rife.reprecacheAction")}
                  size="sm"
                  variant="outline"
                  disabled={rifePrewarming()}
                  onPress={handlePrecache}
                />
              ) : null}
              <Button
                label={t("rife.repairPacks")}
                size="sm"
                variant="outline"
                disabled={!supported() || installing() || rifePrewarming()}
                onPress={() => install(false)}
              />
              <Button
                label={t("rife.rollbackRuntime")}
                size="sm"
                variant="outline"
                disabled={installing() || rifePrewarming() || selfTesting()}
                onPress={() => {
                  const res = rollbackAiPackComponent("runtime");
                  if (res.ok) {
                    toast(t("rife.rollbackDone", { version: res.activeVersion }));
                  } else {
                    toast(t("rife.rollbackUnavailable", { detail: res.detail }));
                  }
                }}
              />
              <Button
                label={t("rife.clearCache", {
                  size: formatBytes(packInstallStatus().cacheUsageBytes),
                })}
                size="sm"
                variant="outline"
                disabled={rifePrewarming() || selfTesting()}
                onPress={() => {
                  const res = clearAiEngineCache("all");
                  if (res.ok) {
                    toast(t("rife.cacheCleared", { size: formatBytes(res.freedBytes) }));
                  }
                }}
              />
              <Button
                label={t("rife.uninstallPacks", {
                  size: formatBytes(packInstallStatus().diskUsageBytes),
                })}
                size="sm"
                variant="destructive"
                disabled={installing() || rifePrewarming() || selfTesting()}
                onPress={() => {
                  const res = uninstallAiPacks();
                  if (res.ok) {
                    toast(t("rife.packsUninstalled", { size: formatBytes(res.freedBytes) }));
                  }
                }}
              />
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
}
