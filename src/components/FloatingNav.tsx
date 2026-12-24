import { Text, View } from "nsh";
import { Button } from "nsh-shadcn";

export type TopRoute = "home" | "library" | "favorites" | "settings";

export interface FloatingNavProps {
  route: TopRoute;
  serverName?: string | null;
  onNavigate: (next: TopRoute) => void;
  onOpenConnect: () => void;
  onOpenSearch: () => void;
}

export function FloatingNav(props: FloatingNavProps) {
  return (
    <View
      class="w-full px-8 py-4 bg-background"
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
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
        class="p-1 rounded-full bg-card border border-border"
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
