import { Text, View } from "nsh";
import { Button } from "nsh-shadcn";

export type TopRoute = "home" | "library" | "favorites" | "settings";

export interface FloatingNavProps {
  route: TopRoute;
  overlay?: boolean;
  serverName?: string | null;
  onNavigate: (next: TopRoute) => void;
  onOpenConnect: () => void;
  onOpenSearch: () => void;
}

export function FloatingNav(props: FloatingNavProps) {
  return (
    <View
      class={props.overlay ? "w-full px-10 py-4" : "w-full px-10 py-4 bg-background border-b border-border"}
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
              justifyContent: "space-between",
            }
          : {
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }
      }
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        {props.route === "settings" ? (
          <Button
            label="返回"
            icon="chevron-left"
            variant="ghost"
            size="sm"
            onPress={() => props.onNavigate("home")}
          />
        ) : (
          <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
            Nexus
          </Text>
        )}
      </View>

      <View
        class="p-1 rounded-full bg-card/85 border border-border"
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <Button
          label="首页"
          variant={props.route === "home" ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("home")}
        />
        <Button
          label="媒体库"
          variant={props.route === "library" ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("library")}
        />
        <Button
          label="收藏"
          variant={props.route === "favorites" ? "secondary" : "ghost"}
          size="sm"
          onPress={() => props.onNavigate("favorites")}
        />
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Button
          label="搜索"
          icon="search"
          variant="ghost"
          size="sm"
          onPress={props.onOpenSearch}
        />
        {props.serverName ? (
          <Button
            label={props.serverName}
            variant="ghost"
            size="sm"
            onPress={props.onOpenConnect}
          />
        ) : null}
        <Button
          icon="settings"
          variant={props.route === "settings" ? "secondary" : "ghost"}
          size="icon-sm"
          accessibilityLabel="应用设置"
          onPress={() => props.onNavigate("settings")}
        />
      </View>
    </View>
  );
}
