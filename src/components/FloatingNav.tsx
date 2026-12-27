import { transition } from "../theme/motion";
import { t } from "nsh/i18n";
import { Text, View } from "nsh";
import { Button } from "nsh-shadcn";

export type TopRoute = "home" | "library" | "favorites" | "settings";

export interface FloatingNavProps {
  route: TopRoute;
  overlay?: boolean;
  showBack?: boolean;
  onBack?: () => void;
  serverName?: string | null;
  onNavigate: (next: TopRoute) => void;
  onOpenConnect: () => void;
  onOpenSearch: () => void;
}

export function FloatingNav(props: FloatingNavProps) {
  return (
    <View
      class={props.overlay ? "w-full px-8 py-4" : "w-full px-8 py-4 bg-background border-b border-border"}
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
            }
          : {
              flexDirection: "row",
              alignItems: "center",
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
      <View
        class="p-1 rounded-full bg-card/85 border border-border"
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <Button
          style={transition()}
          label={t("common.home")}
          variant={props.route === "home" && !props.showBack ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("home")}
        />
        <Button
          style={transition()}
          label={t("common.library")}
          variant={props.route === "library" && !props.showBack ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("library")}
        />
        <Button
          style={transition()}
          label={t("common.favorites")}
          variant={props.route === "favorites" && !props.showBack ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("favorites")}
        />
      </View>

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
          <Button
            style={transition()}
            label={props.serverName}
            variant="ghost"
            size="sm"
            onPress={props.onOpenConnect}
          />
        ) : null}
        <Button
          style={transition()}
          icon="settings"
          variant={props.route === "settings" ? "secondary" : "ghost"}
          size="icon-sm"
          accessibilityLabel={t("common.appSettings")}
          onPress={() => props.onNavigate("settings")}
        />
      </View>
    </View>
  );
}
