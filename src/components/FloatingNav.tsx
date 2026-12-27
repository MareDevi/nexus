import { reducedMotion, transition } from "../theme/motion";
import { t } from "nsh/i18n";
import { Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Button } from "nsh-shadcn";
import { ServerMenu } from "./ServerMenu";

const sections = ["home", "library", "favorites"] as const;
export type TopRoute = (typeof sections)[number] | "settings";

export interface FloatingNavProps {
  route: TopRoute;
  overlay?: boolean;
  scrolled?: boolean;
  showBack?: boolean;
  settingsOpen?: boolean;
  onBack?: () => void;
  serverName?: string | null;
  onNavigate: (next: TopRoute) => void;
  onServerSwitched: () => void;
  onAddServer: () => void;
  onOpenSearch: () => void;
}

export function FloatingNav(props: FloatingNavProps) {
  const showBackdrop = () => !props.overlay || Boolean(props.scrolled);
  return (
    <View
      class={
        showBackdrop()
          ? "w-full px-8 py-4 bg-background/90 border-b border-border"
          : "w-full px-8 py-4"
      }
      style={
        props.overlay
          ? {
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              zIndex: 20,
              flexDirection: "row",
              alignItems: "center",
              ...transition("background-color, border-color, opacity"),
            }
          : {
              flexDirection: "row",
              alignItems: "center",
              ...transition("background-color, border-color, opacity"),
            }
      }
    >
      {/* Left slot: flex: 1 keeps center nav pill pixel-exact centered */}
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-start",
          gap: 10,
        }}
      >
        {props.showBack || props.route === "settings" ? (
          <Button
            style={transition()}
            label={t("common.back")}
            icon="chevron-left"
            variant="ghost"
            size="sm"
            onPress={() => (props.onBack ? props.onBack() : props.onNavigate("home"))}
          />
        ) : (
          <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
            Nexus
          </Text>
        )}
      </View>

      {/* Center floating pill */}
      <Tabs
        orientation="horizontal"
        class="flex-row items-center gap-1 p-1 rounded-full bg-card/85 border border-border"
        indicatorClass={reducedMotion() ? null : "inset-y-1 rounded-full bg-secondary"}
      >
        {sections.map(section => {
          const selected = () => props.route === section && !props.showBack;
          return (
            <Tab
              selected={selected()}
              class={`h-8 px-3 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring active:opacity-70 ${
                selected() ? (reducedMotion() ? "bg-secondary" : "") : "hover:bg-accent/40"
              }`}
              style={transition("opacity")}
              onPress={() => props.onNavigate(section)}
            >
              <Text class={selected() ? "text-sm font-medium text-secondary-foreground" : "text-sm font-medium text-foreground"}>
                {t(`common.${section}`)}
              </Text>
            </Tab>
          );
        })}
      </Tabs>

      {/* Right slot: flex: 1 balances left slot for exact centering */}
      <View
        style={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 6,
        }}
      >
        <Button
          style={transition()}
          label={t("common.search")}
          icon="search"
          variant="ghost"
          size="sm"
          onPress={props.onOpenSearch}
        />
        {props.serverName ? (
          <ServerMenu
            serverName={props.serverName}
            onSwitched={props.onServerSwitched}
            onAddServer={props.onAddServer}
          />
        ) : null}
        <Button
          style={transition()}
          icon="settings"
          variant={props.settingsOpen || props.route === "settings" ? "secondary" : "ghost"}
          size="icon-sm"
          accessibilityLabel={t("common.appSettings")}
          onPress={() => props.onNavigate("settings")}
        />
      </View>
    </View>
  );
}
