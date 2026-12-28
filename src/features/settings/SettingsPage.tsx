import { cleanup, Scroll, signal, Text, View } from "nsh";
import { t, type TranslationKey } from "nsh/i18n";
import { Badge, Button, type ButtonProps } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
import { activeServer } from "../../lib/emby/store";
import type { EmbyServerConfig } from "../../lib/emby/types";
import { uiLayout } from "../../theme/layout";
import { contentMotion, transition } from "../../theme/motion";
import { AppearanceSection } from "./sections/AppearanceSection";
import { DiagnosticsSection } from "./sections/DiagnosticsSection";
import { GeneralSection } from "./sections/GeneralSection";
import { LibrarySection } from "./sections/LibrarySection";
import { PlaybackSection } from "./sections/PlaybackSection";
import { RifeSection } from "./sections/RifeSection";
import { ServersSection } from "./sections/ServersSection";
import { ShadersSection } from "./sections/ShadersSection";
import { TrackersSection } from "./sections/TrackersSection";

export type SettingsSectionId =
  | "general"
  | "appearance"
  | "library"
  | "playback"
  | "shaders"
  | "rife"
  | "servers"
  | "trackers"
  | "diagnostics";

interface NavGroup {
  labelKey: TranslationKey;
  items: Array<{ id: SettingsSectionId; labelKey: TranslationKey; icon: ButtonProps["icon"] }>;
}

const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: "settings.groupApp",
    items: [
      { id: "general", labelKey: "settings.navGeneral", icon: "settings" },
      { id: "appearance", labelKey: "settings.navAppearance", icon: "settings-2" },
      { id: "library", labelKey: "settings.navLibrary", icon: "house" },
    ],
  },
  {
    labelKey: "settings.groupPlayback",
    items: [
      { id: "playback", labelKey: "settings.navPlayback", icon: "audio-waveform" },
      { id: "shaders", labelKey: "settings.navShaders", icon: "sparkles" },
      { id: "rife", labelKey: "settings.navRife", icon: "frame" },
    ],
  },
  {
    labelKey: "settings.groupConnect",
    items: [
      { id: "servers", labelKey: "settings.navServers", icon: "cloud" },
      { id: "trackers", labelKey: "settings.navTrackers", icon: "bookmark" },
      { id: "diagnostics", labelKey: "settings.navDiagnostics", icon: "terminal" },
    ],
  },
];

const SECTION_LABEL_MAP: Record<SettingsSectionId, TranslationKey> = {
  general: "settings.navGeneral",
  appearance: "settings.navAppearance",
  library: "settings.navLibrary",
  playback: "settings.navPlayback",
  shaders: "settings.navShaders",
  rife: "settings.navRife",
  servers: "settings.navServers",
  trackers: "settings.navTrackers",
  diagnostics: "settings.navDiagnostics",
};

export interface SettingsPageProps {
  initialSection?: SettingsSectionId;
  onBack: () => void;
  onAddServer: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onServerSwitched: () => void;
  onDisconnected: () => void;
}

export function SettingsPage(props: SettingsPageProps) {
  const section = signal<SettingsSectionId>(props.initialSection ?? "appearance");
  const errorCount = signal<number>(0);
  const sectionMotion = contentMotion(section);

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

  const isFullWidth = () => section() === "diagnostics";

  return (
    <View class="flex-1 bg-background text-foreground flex-col">
      {/* Top bar (borderless editorial style) */}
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
          <Text class="text-foreground font-semibold text-sm line-clamp-1">
            {`${t("common.settings")} · ${t(SECTION_LABEL_MAP[section()])}`}
          </Text>
        </View>
        {activeServer() ? <Badge label={activeServer()!.name} variant="secondary" /> : null}
      </View>

      {/* Main split: transparent lightweight sidebar + spacious right pane */}
      <View class="flex-1 flex-row min-h-0">
        <Scroll
          class="border-r border-border/60 shrink-0"
          style={{ width: uiLayout.settingsPage.sidebarWidth }}
          smoothWheel
        >
          <View class="p-3.5 gap-5">
            {NAV_GROUPS.map((group) => (
              <View class="gap-1">
                <Text class="text-muted-foreground font-semibold text-xs px-2.5 pb-1">
                  {t(group.labelKey)}
                </Text>
                {group.items.map((item) => {
                  const active = section() === item.id;
                  const showErr = item.id === "diagnostics" && errorCount() > 0;
                  return (
                    <View class="flex-row items-center gap-1">
                      <View class="flex-1 min-w-0">
                        <Button
                          label={t(item.labelKey)}
                          icon={item.icon}
                          style={transition()}
                          variant={active ? "secondary" : "ghost"}
                          size="sm"
                          onPress={() => section.set(item.id)}
                        />
                      </View>
                      {showErr ? (
                        <Badge label={String(errorCount())} variant="destructive" />
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ))}
          </View>
        </Scroll>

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
              {section() === "general" ? <GeneralSection /> : null}
              {section() === "appearance" ? <AppearanceSection /> : null}
              {section() === "library" ? <LibrarySection /> : null}
              {section() === "playback" ? <PlaybackSection /> : null}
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
            </View>
          </Scroll>
        )}
      </View>
    </View>
  );
}
