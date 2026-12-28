import { t } from "nsh/i18n";
import { computed, effect, Scroll, signal, Text, View, type KeyEvent } from "nsh";
import { Badge, Button, Input, Separator, toast } from "nsh-shadcn";
import { persistAppConfig } from "../../lib/config";
import {
  isExternalMpvConfigActive,
  playbackMpvConfigDir,
  playbackShaders,
  shaderShortcutRecording,
} from "../player/preferences";
import { formatMpvKeyName } from "../player/store";
import {
  BUILTIN_SHADERS,
  BUILTIN_SHADER_MAP,
  clonePresetToCustom,
  detectPipelineWarnings,
  formatShaderSummary,
  resolveActiveShaderPreset,
  resolveAllShaderPresets,
  validateShaderShortcut,
  type CustomShaderPreset,
  type ResolvedShaderPreset,
  type ShaderRole,
  type ShaderTier,
} from "../player/shaders";
import {
  prewarmRifeEngine,
  refreshRifeCapabilities,
  rifeCapabilities,
  rifePrefs,
  rifePrewarming,
  shouldWarnRifeHeavyShader,
  updateRifePrefs,
} from "../player/rife";

type RoleFilter = "all" | ShaderRole;

const ROLE_FILTERS: Array<{ value: RoleFilter; labelKey: Parameters<typeof t>[0] }> = [
  { value: "all", labelKey: "shaders.roleAll" },
  { value: "luma-upscale", labelKey: "shaders.roleLuma" },
  { value: "chroma-upscale", labelKey: "shaders.roleChroma" },
  { value: "downscale", labelKey: "shaders.roleDownscale" },
  { value: "restore", labelKey: "shaders.roleRestore" },
  { value: "line-art", labelKey: "shaders.roleLineArt" },
  { value: "sharpen", labelKey: "shaders.roleSharpen" },
  { value: "utility", labelKey: "shaders.roleUtility" },
];

function roleLabel(role: ShaderRole): string {
  switch (role) {
    case "luma-upscale":
      return t("shaders.roleLuma");
    case "chroma-upscale":
      return t("shaders.roleChroma");
    case "downscale":
      return t("shaders.roleDownscale");
    case "restore":
      return t("shaders.roleRestore");
    case "line-art":
      return t("shaders.roleLineArt");
    case "sharpen":
      return t("shaders.roleSharpen");
    case "utility":
      return t("shaders.roleUtility");
  }
}

function tierLabel(tier: ShaderTier): string {
  switch (tier) {
    case "light":
      return t("shaders.tierLight");
    case "medium":
      return t("shaders.tierMedium");
    case "heavy":
      return t("shaders.tierHeavy");
  }
}

export function ShaderSettingsSection() {
  const isExternal = computed(() => isExternalMpvConfigActive(playbackMpvConfigDir()));
  const allPresets = computed(() => resolveAllShaderPresets(playbackShaders()));
  const builtinPresets = computed(() => allPresets().filter((p) => p.builtin));
  const customPresets = computed(() => playbackShaders().customPresets);

  const recordingPresetId = signal<string | null>(null);
  const editingCustomId = signal<string | null>(null);
  const nameDraft = signal<string>("");
  const roleFilter = signal<RoleFilter>("all");
  const shaderSearch = signal<string>("");

  if (!rifeCapabilities()) {
    queueMicrotask(() => {
      if (!rifeCapabilities()) refreshRifeCapabilities();
    });
  }

  effect(() => {
    const active = Boolean(recordingPresetId()) && !isExternal();
    shaderShortcutRecording.set(active);
    return () => {
      shaderShortcutRecording.set(false);
    };
  });

  const filteredCatalog = computed(() => {
    const role = roleFilter();
    const q = shaderSearch().trim().toLowerCase();
    return BUILTIN_SHADERS.filter((item) => {
      if (role !== "all" && item.role !== role) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q);
    });
  });

  function presetDisplayName(preset: ResolvedShaderPreset): string {
    return preset.nameKey ? t(preset.nameKey as Parameters<typeof t>[0]) : preset.name;
  }

  function updatePrefs(updater: (prev: ReturnType<typeof playbackShaders>) => ReturnType<typeof playbackShaders>) {
    const next = updater(playbackShaders());
    playbackShaders.set(next);
    persistAppConfig();
  }

  function handleActivatePreset(presetId: string) {
    if (isExternal()) return;
    updatePrefs((prev) => ({ ...prev, activePresetId: presetId }));
  }

  function handleSetShortcut(preset: ResolvedShaderPreset, key: string) {
    if (isExternal()) return;
    const validation = validateShaderShortcut(key, preset.id, allPresets());
    if (!validation.ok) {
      if (validation.reason === "reserved-player") {
        toast(t("shaders.shortcutConflictPlayer"));
      } else if (validation.reason === "reserved-app") {
        toast(t("shaders.shortcutConflictApp"));
      } else {
        const conflictTarget = allPresets().find((p) => p.id === validation.conflictPresetId);
        const name = conflictTarget ? presetDisplayName(conflictTarget) : validation.conflictPresetName ?? "";
        toast(t("shaders.shortcutConflictPreset", { name }));
      }
      return;
    }

    if (preset.builtin) {
      updatePrefs((prev) => ({
        ...prev,
        builtinShortcuts: { ...prev.builtinShortcuts, [preset.id]: key },
      }));
    } else {
      updatePrefs((prev) => ({
        ...prev,
        customPresets: prev.customPresets.map((c) =>
          c.id === preset.id ? { ...c, shortcut: key || undefined } : c,
        ),
      }));
    }
    recordingPresetId.set(null);
    toast(key ? t("shaders.shortcutSaved", { key }) : t("shaders.shortcutCleared"));
  }

  function handleRecordKeyDown(e: KeyEvent) {
    const targetId = recordingPresetId();
    if (!targetId) return;
    if (e.key === "Escape") {
      recordingPresetId.set(null);
      return;
    }
    const mpvKey = formatMpvKeyName(e);
    if (!mpvKey) return;
    const target = allPresets().find((p) => p.id === targetId);
    if (!target) {
      recordingPresetId.set(null);
      return;
    }
    handleSetShortcut(target, mpvKey);
  }

  function handleClonePreset(preset: ResolvedShaderPreset) {
    if (isExternal()) return;
    const cloned = clonePresetToCustom(
      { ...preset, name: presetDisplayName(preset) },
      customPresets(),
      t("shaders.copySuffix"),
    );
    updatePrefs((prev) => ({
      ...prev,
      customPresets: [...prev.customPresets, cloned],
    }));
    editingCustomId.set(cloned.id);
    nameDraft.set(cloned.name);
  }

  function handleCreateCustomPreset() {
    if (isExternal()) return;
    const created = clonePresetToCustom(
      {
        id: "new",
        name: t("shaders.newCustomPreset"),
        shaders: [],
        shortcut: "",
        builtin: false,
      },
      customPresets(),
      `${customPresets().length + 1}`,
    );
    updatePrefs((prev) => ({
      ...prev,
      customPresets: [...prev.customPresets, created],
    }));
    editingCustomId.set(created.id);
    nameDraft.set(created.name);
  }

  function commitCustomName(id: string) {
    const trimmed = nameDraft().trim();
    if (!trimmed) {
      const existing = customPresets().find((c) => c.id === id);
      if (existing) nameDraft.set(existing.name);
      return;
    }
    const existing = customPresets().find((c) => c.id === id);
    if (existing && existing.name === trimmed) return;
    updateCustomPreset(id, (item) => ({ ...item, name: trimmed }));
  }

  function renderInlineRecorder(presetId: string) {
    if (recordingPresetId() !== presetId || isExternal()) return null;
    return (
      <View
        focusable
        captureKeys="all"
        onKeyDown={handleRecordKeyDown}
        onBlur={() => {
          if (recordingPresetId() === presetId) {
            recordingPresetId.set(null);
          }
        }}
        ref={(node) => {
          const focusable = node as { focus?: () => void } | null;
          if (focusable?.focus) {
            setTimeout(() => focusable.focus?.(), 0);
          }
        }}
        class="rounded-md border border-primary bg-muted/60 px-2.5 py-2 flex-row items-center justify-between gap-2"
      >
        <Text class="text-foreground text-xs font-medium">{t("shaders.pressKeyPrompt")}</Text>
        <Button
          label={t("common.cancel")}
          size="sm"
          variant="ghost"
          onPress={() => recordingPresetId.set(null)}
        />
      </View>
    );
  }

  function handleDeleteCustomPreset(id: string) {
    if (isExternal()) return;
    if (editingCustomId() === id) editingCustomId.set(null);
    if (recordingPresetId() === id) recordingPresetId.set(null);
    updatePrefs((prev) => ({
      ...prev,
      activePresetId: prev.activePresetId === id ? "off" : prev.activePresetId,
      customPresets: prev.customPresets.filter((c) => c.id !== id),
    }));
  }

  function updateCustomPreset(id: string, fn: (item: CustomShaderPreset) => CustomShaderPreset) {
    if (isExternal()) return;
    updatePrefs((prev) => ({
      ...prev,
      customPresets: prev.customPresets.map((c) => (c.id === id ? fn(c) : c)),
    }));
  }

  function moveShader(id: string, index: number, delta: -1 | 1) {
    updateCustomPreset(id, (item) => {
      const nextIndex = index + delta;
      if (nextIndex < 0 || nextIndex >= item.shaders.length) return item;
      const next = [...item.shaders];
      const [moved] = next.splice(index, 1);
      if (moved !== undefined) next.splice(nextIndex, 0, moved);
      return { ...item, shaders: next };
    });
  }

  return (
    <View class="gap-4">
      <View class="gap-1">
        <Text class="text-foreground font-medium text-sm">{t("shaders.sectionTitle")}</Text>
        <Text class="text-muted-foreground text-xs">{t("shaders.sectionDescription")}</Text>
      </View>

      {isExternal() ? (
        <View class="rounded-lg border border-border bg-muted/50 p-3 gap-2">
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground font-medium text-sm">
                {t("shaders.externalModeBannerTitle")}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {t("shaders.externalModeBannerDesc")}
              </Text>
            </View>
            <Button
              label={t("shaders.clearExternalDir")}
              size="sm"
              variant="outline"
              onPress={() => {
                playbackMpvConfigDir.set("");
                persistAppConfig();
              }}
            />
          </View>
        </View>
      ) : null}

      <View class={isExternal() ? "gap-4 opacity-50" : "gap-4"}>
        {/* Built-in 8 Presets */}
        <View class="gap-2">
          <Text class="text-muted-foreground font-semibold text-xs">
            {t("shaders.builtinGroup")}
          </Text>
          <View class="gap-2">
            {builtinPresets().map((preset) => {
              const isActive = playbackShaders().activePresetId === preset.id;
              return (
                <View class="rounded-md border border-border p-2.5 gap-2">
                  <View class="flex-row items-center justify-between gap-2 flex-wrap">
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-2 flex-wrap">
                        <Text class="text-foreground font-medium text-sm">
                          {presetDisplayName(preset)}
                        </Text>
                        {isActive ? <Badge label={t("shaders.activeBadge")} variant="default" /> : null}
                        <Badge
                          label={preset.shortcut || t("shaders.noShortcut")}
                          variant="secondary"
                        />
                      </View>
                      <Text class="text-muted-foreground text-xs">
                        {preset.shaders.length > 0
                          ? formatShaderSummary(preset.shaders)
                          : t("shaders.pipelineEmpty")}
                      </Text>
                    </View>

                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      {!isActive ? (
                        <Button
                          label={t("shaders.activate")}
                          size="sm"
                          variant="outline"
                          disabled={isExternal()}
                          onPress={() => handleActivatePreset(preset.id)}
                        />
                      ) : null}
                      <Button
                        label={t("shaders.recordShortcut")}
                        size="sm"
                        variant="ghost"
                        disabled={isExternal()}
                        onPress={() => recordingPresetId.set(preset.id)}
                      />
                      {preset.shortcut ? (
                        <Button
                          label={t("shaders.clearShortcut")}
                          size="sm"
                          variant="ghost"
                          disabled={isExternal()}
                          onPress={() => handleSetShortcut(preset, "")}
                        />
                      ) : null}
                      {preset.id !== "off" ? (
                        <Button
                          label={t("shaders.clonePreset")}
                          icon="copy"
                          size="sm"
                          variant="outline"
                          disabled={isExternal()}
                          onPress={() => handleClonePreset(preset)}
                        />
                      ) : null}
                    </View>
                  </View>
                  {renderInlineRecorder(preset.id)}
                </View>
              );
            })}
          </View>
        </View>

        <Separator />

        {/* Custom Presets & Pipeline Builder */}
        <View class="gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-muted-foreground font-semibold text-xs">
              {t("shaders.customGroup")}
            </Text>
            <Button
              label={t("shaders.newCustomPreset")}
              icon="plus"
              size="sm"
              variant="outline"
              disabled={isExternal()}
              onPress={handleCreateCustomPreset}
            />
          </View>

          {customPresets().map((custom) => {
            const resolved: ResolvedShaderPreset = {
              id: custom.id,
              name: custom.name,
              shaders: custom.shaders,
              shortcut: custom.shortcut?.trim() ?? "",
              builtin: false,
            };
            const isActive = playbackShaders().activePresetId === custom.id;
            const isEditing = editingCustomId() === custom.id;
            const warnings = detectPipelineWarnings(custom.shaders);

            return (
              <View class="rounded-md border border-border p-3 gap-3">
                <View class="flex-row items-center justify-between gap-2 flex-wrap">
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <Text class="text-foreground font-medium text-sm">{custom.name}</Text>
                      {isActive ? <Badge label={t("shaders.activeBadge")} variant="default" /> : null}
                      <Badge
                        label={resolved.shortcut || t("shaders.noShortcut")}
                        variant="secondary"
                      />
                    </View>
                    <Text class="text-muted-foreground text-xs">
                      {custom.shaders.length > 0
                        ? formatShaderSummary(custom.shaders)
                        : t("shaders.pipelineEmpty")}
                    </Text>
                  </View>

                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    {!isActive ? (
                      <Button
                        label={t("shaders.activate")}
                        size="sm"
                        variant="outline"
                        disabled={isExternal()}
                        onPress={() => handleActivatePreset(custom.id)}
                      />
                    ) : null}
                    <Button
                      label={t("shaders.recordShortcut")}
                      size="sm"
                      variant="ghost"
                      disabled={isExternal()}
                      onPress={() => recordingPresetId.set(custom.id)}
                    />
                    {resolved.shortcut ? (
                      <Button
                        label={t("shaders.clearShortcut")}
                        size="sm"
                        variant="ghost"
                        disabled={isExternal()}
                        onPress={() => handleSetShortcut(resolved, "")}
                      />
                    ) : null}
                    <Button
                      label={isEditing ? t("shaders.doneEditing") : t("shaders.editPreset")}
                      size="sm"
                      variant={isEditing ? "secondary" : "outline"}
                      disabled={isExternal()}
                      onPress={() => {
                        if (isEditing) {
                          commitCustomName(custom.id);
                          editingCustomId.set(null);
                        } else {
                          nameDraft.set(custom.name);
                          editingCustomId.set(custom.id);
                        }
                      }}
                    />
                    <Button
                      label={t("shaders.deletePreset")}
                      icon="trash-2"
                      size="sm"
                      variant="ghost"
                      disabled={isExternal()}
                      onPress={() => handleDeleteCustomPreset(custom.id)}
                    />
                  </View>
                </View>

                {renderInlineRecorder(custom.id)}

                {isEditing && !isExternal() ? (
                  <View class="gap-3 pt-2 border-t border-border">
                    <Input
                      value={nameDraft()}
                      placeholder={t("shaders.customNamePlaceholder")}
                      onChange={(e) => nameDraft.set(e.value)}
                      onBlur={() => commitCustomName(custom.id)}
                    />

                    {/* Ordered Pipeline */}
                    <View class="gap-1.5">
                      <Text class="text-muted-foreground font-semibold text-xs">
                        {t("shaders.pipelineTitle")}
                      </Text>
                      {custom.shaders.length === 0 ? (
                        <Text class="text-muted-foreground text-xs">
                          {t("shaders.pipelineEmpty")}
                        </Text>
                      ) : (
                        custom.shaders.map((shaderId, idx) => {
                          const info = BUILTIN_SHADER_MAP.get(shaderId);
                          return (
                            <View class="flex-row items-center justify-between gap-2 rounded border border-border bg-muted/30 px-2.5 py-1.5">
                              <View class="flex-row items-center gap-2 flex-1 min-w-0 flex-wrap">
                                <Text class="text-muted-foreground text-xs font-medium">
                                  {`${idx + 1}.`}
                                </Text>
                                <Text class="text-foreground text-xs font-medium">
                                  {info?.name ?? shaderId}
                                </Text>
                                {info ? (
                                  <Badge label={roleLabel(info.role)} variant="outline" />
                                ) : null}
                                {info ? (
                                  <Badge label={tierLabel(info.tier)} variant="secondary" />
                                ) : null}
                              </View>
                              <View class="flex-row items-center gap-1">
                                <Button
                                  label={t("shaders.moveUp")}
                                  size="sm"
                                  variant="ghost"
                                  disabled={idx === 0}
                                  onPress={() => moveShader(custom.id, idx, -1)}
                                />
                                <Button
                                  label={t("shaders.moveDown")}
                                  size="sm"
                                  variant="ghost"
                                  disabled={idx === custom.shaders.length - 1}
                                  onPress={() => moveShader(custom.id, idx, 1)}
                                />
                                <Button
                                  label={t("shaders.removeShader")}
                                  size="sm"
                                  variant="ghost"
                                  onPress={() =>
                                    updateCustomPreset(custom.id, (item) => ({
                                      ...item,
                                      shaders: item.shaders.filter((_, i) => i !== idx),
                                    }))
                                  }
                                />
                              </View>
                            </View>
                          );
                        })
                      )}

                      {warnings.map((w) => {
                        const names = w.shaders
                          .map((s) => BUILTIN_SHADER_MAP.get(s)?.name ?? s)
                          .join(", ");
                        const text =
                          w.code === "duplicate-shader"
                            ? t("shaders.warnDuplicate", { names })
                            : w.code === "multiple-luma-upscalers"
                              ? t("shaders.warnMultipleLuma", { names })
                              : t("shaders.warnMultipleChroma", { names });
                        return (
                          <View class="rounded border border-border bg-muted/50 px-2.5 py-1.5">
                            <Text class="text-foreground text-xs">{text}</Text>
                          </View>
                        );
                      })}
                    </View>

                    {/* Add from Built-in Catalog */}
                    <View class="gap-2">
                      <Text class="text-muted-foreground font-semibold text-xs">
                        {t("shaders.addShaderTitle")}
                      </Text>
                      <Input
                        value={shaderSearch()}
                        placeholder={t("shaders.searchShaderPlaceholder")}
                        onChange={(e) => shaderSearch.set(e.value)}
                      />
                      <View class="flex-row flex-wrap gap-1.5">
                        {ROLE_FILTERS.map((rf) => (
                          <Button
                            label={t(rf.labelKey)}
                            size="sm"
                            variant={roleFilter() === rf.value ? "default" : "outline"}
                            onPress={() => roleFilter.set(rf.value)}
                          />
                        ))}
                      </View>
                      <Scroll class="max-h-56 rounded border border-border p-1.5" smoothWheel>
                        <View class="gap-1">
                          {filteredCatalog().map((shader) => (
                            <View class="flex-row items-center justify-between gap-2 px-2 py-1 rounded">
                              <View class="flex-row items-center gap-2 flex-1 min-w-0 flex-wrap">
                                <Text class="text-foreground text-xs font-medium">
                                  {shader.name}
                                </Text>
                                <Badge label={roleLabel(shader.role)} variant="outline" />
                                <Badge label={tierLabel(shader.tier)} variant="secondary" />
                              </View>
                              <Button
                                label={t("shaders.addShader")}
                                icon="plus"
                                size="sm"
                                variant="ghost"
                                onPress={() =>
                                  updateCustomPreset(custom.id, (item) => ({
                                    ...item,
                                    shaders: [...item.shaders, shader.id],
                                  }))
                                }
                              />
                            </View>
                          ))}
                        </View>
                      </Scroll>
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>

        <Separator />

        {/* RIFE Frame Interpolation (HolyWu/vs-rife + TensorRT FP16) */}
        <View class="gap-2.5">
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground font-semibold text-sm">{t("rife.title")}</Text>
              <Text class="text-muted-foreground text-xs">{t("rife.desc")}</Text>
            </View>
            <Button
              label={t("rife.probe")}
              size="sm"
              variant="outline"
              onPress={() => refreshRifeCapabilities()}
            />
          </View>

          {(() => {
            const caps = rifeCapabilities() ?? {
              mpvVapourSynthSupported: false,
              vsrifeAvailable: false,
              trtAvailable: false,
              trtCacheDir: "",
              trtCachedEngines: 0,
            };
            const prefs = rifePrefs();
            const canEnable = caps.mpvVapourSynthSupported && caps.vsrifeAvailable;
            const activeShaders = resolveActiveShaderPreset(playbackShaders()).shaders;
            const heavyWarn = shouldWarnRifeHeavyShader(prefs.enabled, activeShaders);
            return (
              <View class="rounded-md border border-border p-3 gap-2.5">
                <View class="flex-row items-center justify-between gap-2 flex-wrap">
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Badge
                      label={caps.mpvVapourSynthSupported ? t("rife.mpvSupported") : t("rife.mpvUnsupported")}
                      variant={caps.mpvVapourSynthSupported ? "secondary" : "destructive"}
                    />
                    <Badge
                      label={caps.vsrifeAvailable ? t("rife.pluginReady") : t("rife.pluginMissing")}
                      variant={caps.vsrifeAvailable ? "secondary" : "outline"}
                    />
                    <Badge
                      label={caps.trtAvailable ? t("rife.trtReady") : t("rife.trtMissing")}
                      variant={caps.trtAvailable ? "secondary" : "outline"}
                    />
                    {caps.trtCachedEngines > 0 ? (
                      <Badge
                        label={t("rife.engineCached", { count: caps.trtCachedEngines })}
                        variant="secondary"
                      />
                    ) : null}
                  </View>
                  <Button
                    label={prefs.enabled ? t("rife.enabled") : t("rife.disabled")}
                    size="sm"
                    variant={prefs.enabled ? "default" : "outline"}
                    disabled={!canEnable}
                    onPress={() => updateRifePrefs({ enabled: !prefs.enabled })}
                  />
                </View>

                <View class="flex-row items-center gap-2 flex-wrap">
                  <Text class="text-xs text-muted-foreground">{t("rife.mode")}</Text>
                  {(["2x", "60fps"] as const).map((m) => (
                    <Button
                      label={m}
                      size="xs"
                      variant={prefs.mode === m ? "secondary" : "outline"}
                      disabled={!canEnable}
                      onPress={() => updateRifePrefs({ mode: m })}
                    />
                  ))}
                  <Button
                    label={t("rife.trtToggle")}
                    size="xs"
                    variant={prefs.trt ? "secondary" : "outline"}
                    disabled={!canEnable || !caps.trtAvailable}
                    onPress={() => updateRifePrefs({ trt: !prefs.trt })}
                  />
                  <Button
                    label={t("rife.bypass4k")}
                    size="xs"
                    variant={prefs.bypassAbove1080p ? "secondary" : "outline"}
                    disabled={!canEnable}
                    onPress={() => updateRifePrefs({ bypassAbove1080p: !prefs.bypassAbove1080p })}
                  />
                  <Button
                    label={rifePrewarming() ? t("rife.prewarming") : t("rife.prewarm")}
                    size="xs"
                    variant="outline"
                    disabled={!canEnable || rifePrewarming()}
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

                <Text class="text-xs text-muted-foreground">{t("rife.copyBackNotice")}</Text>
                {heavyWarn ? (
                  <Text class="text-xs text-destructive">{t("rife.heavyShaderHint")}</Text>
                ) : null}
              </View>
            );
          })()}
        </View>
      </View>
    </View>
  );
}
