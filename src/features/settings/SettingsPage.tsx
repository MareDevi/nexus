import { cleanup, Scroll, signal, Text, View, windowSize } from "nsh";
import { t } from "nsh/i18n";
import { Button } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
import { activeServer } from "../../lib/emby/store";
import type { EmbyServerConfig } from "../../lib/emby/types";
import { uiLayout } from "../../theme/layout";
import { contentMotion, transition } from "../../theme/motion";
import {
  SETTINGS_CATEGORIES,
  categoryForSection,
  findCategoryMeta,
  findSectionMeta,
  resolveInitialSettingsSection,
  sectionsForCategory,
  type SettingsCategoryId,
  type SettingsInitialSectionInput,
  type SettingsSectionId,
} from "./navigation";
import { AboutSection } from "./sections/AboutSection";
import { AppearanceSection } from "./sections/AppearanceSection";
import { DanmakuSection } from "./sections/DanmakuSection";
import { DiagnosticsSection } from "./sections/DiagnosticsSection";
import { GeneralSection } from "./sections/GeneralSection";
import { LibrarySection } from "./sections/LibrarySection";
import { PlaybackSection } from "./sections/PlaybackSection";
import { RifeSection } from "./sections/RifeSection";
import { ServersSection } from "./sections/ServersSection";
import { ShadersSection } from "./sections/ShadersSection";
import { ShortcutsSection } from "./sections/ShortcutsSection";
import { SubtitleKernelSection } from "./sections/SubtitleKernelSection";
import { TrackersSection } from "./sections/TrackersSection";
import { TypographySection } from "./sections/TypographySection";

export type { SettingsCategoryId, SettingsSectionId, SettingsInitialSectionInput };

export interface SettingsPageProps {
  initialSection?: SettingsInitialSectionInput;
  onBack: () => void;
  onAddServer: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onServerSwitched: () => void;
  onDisconnected: () => void;
}

export function SettingsPage(props: SettingsPageProps) {
  const initial = resolveInitialSettingsSection(props.initialSection);
  const section = signal<SettingsSectionId>(initial);
  const category = signal<SettingsCategoryId>(categoryForSection(initial));
  const lastSectionByCategory = new Map<SettingsCategoryId, SettingsSectionId>([
    [categoryForSection(initial), initial],
  ]);
  const errorCount = signal<number>(0);
  const sectionMotion = contentMotion(section);

  function selectCategory(nextCat: SettingsCategoryId) {
    category.set(nextCat);
    const remembered = lastSectionByCategory.get(nextCat);
    const target = remembered ?? sectionsForCategory(nextCat)[0]?.id ?? "theme-colors";
    section.set(target);
  }

  function selectSection(nextSec: SettingsSectionId) {
    const parentCat = categoryForSection(nextSec);
    category.set(parentCat);
    lastSectionByCategory.set(parentCat, nextSec);
    section.set(nextSec);
  }

  let closed = false;
  async function pollErrorCount() {
    try {
      const raw = await Diagnostics.query(JSON.stringify({ countsOnly: true }));
      if (closed) return;
      const data = JSON.parse(raw) as { counts?: { error?: number } };
      if (typeof data.counts?.error === "number") {
        errorCount.set(data.counts.error);
      }
    } catch {
      // ignore polling errors
    }
  }

  void pollErrorCount();
  const timer = setInterval(() => void pollErrorCount(), 3000);
  cleanup(() => {
    closed = true;
    clearInterval(timer);
  });

  const isNarrow = () => windowSize().width < uiLayout.settingsPage.narrowBreakpoint;
  const col1Width = () =>
    isNarrow()
      ? uiLayout.settingsPage.primaryColNarrowWidth
      : uiLayout.settingsPage.primaryColWidth;
  const col2Width = () =>
    isNarrow()
      ? uiLayout.settingsPage.secondaryColNarrowWidth
      : uiLayout.settingsPage.secondaryColWidth;
  const isFullWidth = () => section() === "diagnostics";

  const activeCatMeta = () => findCategoryMeta(category());
  const activeSecMeta = () => findSectionMeta(section());

  return (
    <View class="flex-1 bg-background text-foreground flex-col">
      {/* Clean single-line top bar */}
      <View class="h-12 px-5 border-b border-border/60 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-3 min-w-0">
          <Button
            style={transition()}
            label={t("common.back")}
            icon="chevron-left"
            variant="outline"
            size="sm"
            onPress={() => props.onBack()}
          />
          <View class="flex-row items-center gap-1.5 min-w-0">
            <Text class="text-muted-foreground text-xs">{t("common.settings")}</Text>
            <Text class="text-muted-foreground text-xs">/</Text>
            <Text class="text-muted-foreground text-xs">{t(activeCatMeta().labelKey)}</Text>
            <Text class="text-muted-foreground text-xs">/</Text>
            <Text class="text-foreground font-semibold text-xs line-clamp-1">
              {t(activeSecMeta().labelKey)}
            </Text>
          </View>
        </View>
        {activeServer() ? (
          <Text class="text-muted-foreground text-xs shrink-0 line-clamp-1">
            {activeServer()!.name}
          </Text>
        ) : null}
      </View>

      {/* Three-column layout: Primary categories | Sub-sections | Focused content */}
      <View class="flex-1 flex-row min-h-0">
        {/* Column 1: 5 Primary Categories */}
        <Scroll
          class="border-r border-border/60 shrink-0"
          style={{ width: col1Width() }}
          smoothWheel
        >
          <View class="p-3 gap-1">
            {SETTINGS_CATEGORIES.map((cat) => {
              const active = category() === cat.id;
              const showErr = cat.id === "system" && errorCount() > 0;
              return (
                <View class="flex-row items-center gap-1.5">
                  <View class="flex-1 min-w-0">
                    <Button
                      label={t(cat.labelKey)}
                      icon={cat.icon}
                      style={transition()}
                      variant={active ? "secondary" : "ghost"}
                      size="sm"
                      onPress={() => selectCategory(cat.id)}
                    />
                  </View>
                  {showErr ? (
                    <Text class="text-destructive font-semibold text-xs tabular-nums shrink-0 pr-1">
                      {String(errorCount())}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </Scroll>

        {/* Column 2: Sub-sections of active category */}
        <Scroll
          class="border-r border-border/60 shrink-0"
          style={{ width: col2Width() }}
          smoothWheel
        >
          <View class="p-3 gap-1">
            <Text class="text-muted-foreground font-semibold text-xs px-2.5 pt-1 pb-2">
              {t(activeCatMeta().labelKey)}
            </Text>
            {activeCatMeta().sections.map((item) => {
              const active = section() === item.id;
              const showErr = item.id === "diagnostics" && errorCount() > 0;
              return (
                <View
                  focusable
                  onPress={() => selectSection(item.id)}
                  style={transition("background-color")}
                  class={
                    active
                      ? "px-2.5 py-2 rounded-md bg-secondary/80 gap-0.5"
                      : "px-2.5 py-2 rounded-md hover:bg-accent/50 gap-0.5"
                  }
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <Text
                      class={
                        active
                          ? "text-foreground font-medium text-sm line-clamp-1"
                          : "text-foreground/85 font-normal text-sm line-clamp-1"
                      }
                    >
                      {t(item.labelKey)}
                    </Text>
                    {showErr ? (
                      <Text class="text-destructive font-semibold text-xs tabular-nums shrink-0">
                        {String(errorCount())}
                      </Text>
                    ) : null}
                  </View>
                  <Text class="text-muted-foreground text-xs line-clamp-1">
                    {t(item.descKey)}
                  </Text>
                </View>
              );
            })}
          </View>
        </Scroll>

        {/* Column 3: Focused section content */}
        {isFullWidth() ? (
          <View class="flex-1 min-w-0 min-h-0 flex-col" style={sectionMotion}>
            <DiagnosticsSection />
          </View>
        ) : (
          <Scroll class="flex-1 min-w-0" contentStyle={{ width: "100%" }} smoothWheel>
            <View
              class="w-full self-center px-9 py-7"
              style={{ maxWidth: uiLayout.settingsPage.contentMaxWidth, ...sectionMotion }}
            >
              {section() === "theme-colors" ? <AppearanceSection /> : null}
              {section() === "typography" ? <TypographySection /> : null}
              {section() === "language-motion" ? <GeneralSection /> : null}
              {section() === "library" ? <LibrarySection /> : null}
              {section() === "shortcuts" ? <ShortcutsSection /> : null}
              {section() === "playback-behavior" ? <PlaybackSection /> : null}
              {section() === "subtitle-kernel" ? <SubtitleKernelSection /> : null}
              {section() === "danmaku" ? <DanmakuSection /> : null}
              {section() === "shaders" ? <ShadersSection /> : null}
              {section() === "rife" ? <RifeSection /> : null}
              {section() === "servers" ? (
                <ServersSection
                  onAddServer={props.onAddServer}
                  onEditServer={props.onEditServer}
                  onServerSwitched={props.onServerSwitched}
                  onDisconnected={props.onDisconnected}
                />
              ) : null}
              {section() === "trackers" ? <TrackersSection /> : null}
              {section() === "about" ? <AboutSection /> : null}
            </View>
          </Scroll>
        )}
      </View>
    </View>
  );
}
