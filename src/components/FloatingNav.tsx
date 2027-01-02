import { navMotionStyle, reducedMotion, scrollNavMotion, transition } from "../theme/motion";
import { t } from "nsh/i18n";
import { computed, Text, View, type AnimatedValue } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { Button } from "nsh-shadcn";
import { NexusBrand } from "./NexusBrand";
import { ServerMenu } from "./ServerMenu";

const sections = ["home", "library", "favorites"] as const;
export type TopRoute = "home" | "library" | "music" | "favorites" | "settings";

export interface FloatingNavProps {
  route: TopRoute;
  overlay?: boolean;
  scrolled?: boolean;
  scrollY?: AnimatedValue;
  solidBackdrop?: boolean;
  showBack?: boolean;
  settingsOpen?: boolean;
  showMusic?: boolean;
  pureMusicOnly?: boolean;
  onBack?: () => void;
  serverName?: string | null;
  onNavigate: (next: TopRoute) => void;
  onServerSwitched: () => void;
  onAddServer: () => void;
  onOpenSearch: () => void;
}

export function FloatingNav(props: FloatingNavProps) {
  const visibleSections = () => {
    if (props.pureMusicOnly) return ["music"] as const;
    return props.showMusic
      ? (["home", "library", "music", "favorites"] as const)
      : (["home", "library", "favorites"] as const);
  };
  const scrollDriven = computed(() => (props.scrollY ? scrollNavMotion(props.scrollY) : null));
  const useAnimatedBackdrop = () =>
    Boolean(props.overlay && !props.solidBackdrop && scrollDriven() && !reducedMotion());
  const showStaticBackdrop = () =>
    !useAnimatedBackdrop() && (!props.overlay || Boolean(props.solidBackdrop) || Boolean(props.scrolled));
  const navTransform = () => {
    const driven = scrollDriven();
    return props.overlay && driven
      ? navMotionStyle(driven.navTranslateY, driven.navBgOpacity).transform
      : [];
  };

  return (
    <View
      class={
        showStaticBackdrop()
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
              transform: navTransform(),
              ...transition("background-color, border-color, opacity"),
            }
          : {
              flexDirection: "row",
              alignItems: "center",
              ...transition("background-color, border-color, opacity"),
            }
      }
    >
      {useAnimatedBackdrop() && scrollDriven() ? (
        <View
          class="inset-0 bg-background border-b border-border"
          style={{
            position: "absolute",
            pointerEvents: "none",
            opacity: scrollDriven()!.navBgOpacity,
          }}
        />
      ) : null}

      {/* Left slot: flex: 1 keeps center nav pill pixel-exact centered */}
      <View class="flex-1 flex-row items-center justify-start gap-2">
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
          <NexusBrand />
        )}
      </View>

      {/* Center floating pill */}
      <Tabs
        orientation="horizontal"
        class="flex-row items-center gap-1 p-1 rounded-full bg-card/85 border border-border"
        indicatorClass={reducedMotion() ? null : "inset-y-1 rounded-full bg-secondary"}
      >
        {visibleSections().map(section => {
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
              <Text class={selected() ? "text-sm font-semibold text-secondary-foreground" : "text-sm font-normal text-foreground/80"}>
                {t(`common.${section}`)}
              </Text>
            </Tab>
          );
        })}
      </Tabs>

      {/* Right slot: flex: 1 balances left slot for exact centering */}
      <View class="flex-1 flex-row items-center justify-end gap-2">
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
