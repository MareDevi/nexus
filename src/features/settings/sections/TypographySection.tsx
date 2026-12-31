import { Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Input } from "nsh-shadcn";
import { SystemFonts } from "nexus-native";
import { persistAppConfig } from "../../../lib/config";
import { uiLayout } from "../../../theme/layout";
import {
  FONT_SCALE_PRESETS,
  RADIUS_PRESETS,
  formatFontStack,
  type FontScalePreference,
  type RadiusPresetPx,
} from "../../../theme/presets";
import {
  activeRadiusPx,
  fontScalePreference,
  monoFontFamily,
  setFontScalePreference,
  setMonoFontFamilyPreference,
  setRadiusPreference,
  setUiFontFamilyPreference,
  uiFontFamily,
} from "../../../theme/store";

let cachedSystemFonts: string[] | null = null;

async function loadSystemFonts(): Promise<string[]> {
  if (cachedSystemFonts !== null && cachedSystemFonts.length > 0) {
    return cachedSystemFonts;
  }
  try {
    const list = await SystemFonts.listFamilies();
    cachedSystemFonts = list;
    return list;
  } catch {
    return [];
  }
}

function FontFamilyPicker(props: {
  title: string;
  hint: string;
  value: string | null;
  placeholder: string;
  families: readonly string[];
  onChange: (family: string | null) => void;
}) {
  const query = signal("");
  const pickerOpen = signal(false);

  const matched = () => {
    const q = query().trim().toLowerCase();
    if (!q) return props.families;
    return props.families.filter((f) => f.toLowerCase().includes(q));
  };

  const filtered = () => matched().slice(0, uiLayout.settingsPage.fontListLimit);

  return (
    <View class="gap-2.5">
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-foreground font-medium text-sm">{props.title}</Text>
          <Text class="text-muted-foreground text-xs">{props.hint}</Text>
        </View>
        <View class="flex-row items-center gap-2">
          <Button
            label={pickerOpen() ? t("common.close") : (props.value ?? t("settings.fontSystemDefault"))}
            size="sm"
            variant="outline"
            onPress={() => pickerOpen.set(!pickerOpen())}
          />
          {props.value ? (
            <Button
              label={t("settings.resetDefault")}
              size="sm"
              variant="ghost"
              onPress={() => {
                props.onChange(null);
                pickerOpen.set(false);
              }}
            />
          ) : null}
        </View>
      </View>

      {pickerOpen() ? (
        <View class="gap-2 border-t border-border/60 pt-3">
          <View class="flex-row items-center gap-2">
            <View class="flex-1 min-w-0">
              <Input
                value={query()}
                placeholder={props.placeholder}
                onChange={(e) => query.set(e.value)}
              />
            </View>
            {query().trim() ? (
              <Button
                label={t("settings.applyTypedFont")}
                size="sm"
                variant="outline"
                onPress={() => {
                  props.onChange(query().trim());
                  pickerOpen.set(false);
                }}
              />
            ) : null}
          </View>

          <Scroll style={{ maxHeight: uiLayout.settingsPage.fontListMaxHeight }} smoothWheel>
            <View class="gap-0.5">
              <View
                focusable
                onPress={() => {
                  props.onChange(null);
                  pickerOpen.set(false);
                }}
                class={
                  props.value === null
                    ? "flex-row items-center justify-between px-2.5 py-1.5 rounded-sm bg-muted/60"
                    : "flex-row items-center justify-between px-2.5 py-1.5 rounded-sm hover:bg-accent/40"
                }
              >
                <Text class="text-foreground text-xs font-medium">
                  {t("settings.fontSystemDefault")}
                </Text>
                {props.value === null ? <Text class="text-foreground text-xs">✓</Text> : null}
              </View>

              <Each of={filtered()}>
                {(family) => {
                  const active = () => props.value === family();
                  return (
                    <View
                      focusable
                      onPress={() => {
                        props.onChange(family());
                        pickerOpen.set(false);
                      }}
                      class={
                        active()
                          ? "flex-row items-center justify-between px-2.5 py-1.5 rounded-sm bg-muted/60"
                          : "flex-row items-center justify-between px-2.5 py-1.5 rounded-sm hover:bg-accent/40"
                      }
                    >
                      <Text class="text-foreground text-xs line-clamp-1">{family()}</Text>
                      {active() ? <Text class="text-foreground text-xs shrink-0">✓</Text> : null}
                    </View>
                  );
                }}
              </Each>

              {filtered().length === 0 ? (
                <Text class="text-muted-foreground text-xs px-2.5 py-2">
                  {t("settings.fontNoMatch")}
                </Text>
              ) : matched().length > uiLayout.settingsPage.fontListLimit ? (
                <Text class="text-muted-foreground text-xs px-2.5 py-1.5">
                  {t("settings.fontListTruncated", {
                    shown: uiLayout.settingsPage.fontListLimit,
                    total: matched().length,
                  })}
                </Text>
              ) : null}
            </View>
          </Scroll>
        </View>
      ) : null}
    </View>
  );
}

function fontScaleLabel(scale: FontScalePreference): string {
  if (scale === "system") return t("common.system");
  return `${Math.round(scale * 100)}%`;
}

export function TypographySection() {
  const families = signal<string[]>(cachedSystemFonts ?? []);
  void loadSystemFonts().then((list) => families.set(list));

  function handleUiFont(family: string | null) {
    setUiFontFamilyPreference(family);
    persistAppConfig();
  }

  function handleMonoFont(family: string | null) {
    setMonoFontFamilyPreference(family);
    persistAppConfig();
  }

  function handleFontScale(scale: FontScalePreference) {
    setFontScalePreference(scale);
    persistAppConfig();
  }

  function handleRadius(px: RadiusPresetPx) {
    setRadiusPreference(px);
    persistAppConfig();
  }

  const uiPreviewStack = () => formatFontStack(uiFontFamily(), "sans-serif") ?? undefined;
  const monoPreviewStack = () => formatFontStack(monoFontFamily(), "monospace") ?? undefined;

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navTypography")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.typographyDescription")}</Text>
      </View>

      <View class="border-t border-border/70 pt-5 gap-5">
        <FontFamilyPicker
          title={t("settings.uiFontTitle")}
          hint={t("settings.uiFontHint")}
          value={uiFontFamily()}
          placeholder={t("settings.fontSearchPlaceholder")}
          families={families()}
          onChange={handleUiFont}
        />

        <FontFamilyPicker
          title={t("settings.monoFontTitle")}
          hint={t("settings.monoFontHint")}
          value={monoFontFamily()}
          placeholder={t("settings.fontSearchPlaceholder")}
          families={families()}
          onChange={handleMonoFont}
        />
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="gap-0.5">
          <Text class="text-foreground font-medium text-sm">{t("settings.fontScaleTitle")}</Text>
          <Text class="text-muted-foreground text-xs">{t("settings.fontScaleHint")}</Text>
        </View>
        <View class="flex-row flex-wrap gap-2">
          {FONT_SCALE_PRESETS.map((scale) => (
            <Button
              label={fontScaleLabel(scale)}
              size="sm"
              variant={fontScalePreference() === scale ? "default" : "outline"}
              onPress={() => handleFontScale(scale)}
            />
          ))}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <Text class="text-foreground font-medium text-sm">{t("settings.radiusPresets")}</Text>
          <View class="flex-row flex-wrap gap-2">
            {RADIUS_PRESETS.map((item) => (
              <Button
                label={t(item.labelKey)}
                size="sm"
                variant={activeRadiusPx() === item.px ? "default" : "outline"}
                onPress={() => handleRadius(item.px)}
              />
            ))}
          </View>
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-2">
        <Text class="text-muted-foreground text-xs">{t("settings.typographyPreviewLabel")}</Text>
        <Text
          class="text-foreground font-semibold text-base"
          style={uiPreviewStack() ? { fontFamily: uiPreviewStack() } : undefined}
        >
          {t("settings.typographyPreviewSample")}
        </Text>
        <Text
          class="text-muted-foreground text-xs font-mono"
          style={monoPreviewStack() ? { fontFamily: monoPreviewStack() } : undefined}
        >
          {"2026-12-29 20:14:08 [INFO] mpv.hwdec=auto-safe · 3840x2160 HEVC 10bit"}
        </Text>
      </View>
    </View>
  );
}
