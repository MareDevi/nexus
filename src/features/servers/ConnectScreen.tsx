import { contentMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Scroll, Text, View, signal } from "nsh";
import { Badge, Button, Separator, toast } from "nsh-shadcn";
import { NexusBrand } from "../../components/NexusBrand";
import {
  discoveredServers,
  scanLanEmbyServers,
} from "../../lib/emby/store";
import {
  resolveServerKind,
  type EmbyServerConfig,
  type MediaServerKind,
} from "../../lib/emby/types";
import { ServerCardList } from "./ServerCardList";

export interface ConnectScreenProps {
  onConnected: () => void;
  onOpenSettings: () => void;
  onAddServer: (prefill?: { url?: string; name?: string; kind?: MediaServerKind }) => void;
  onEditServer: (server: EmbyServerConfig) => void;
}

export function ConnectScreen(props: ConnectScreenProps) {
  const scanning = signal(false);

  async function handleLanScan() {
    if (scanning()) return;
    scanning.set(true);
    try {
      const found = await scanLanEmbyServers(600);
      if (found.length === 0) {
        toast(t("source.noneFound"));
      } else {
        toast(t(found.length === 1 ? "source.foundOne" : "source.foundMany", { count: found.length }));
      }
    } finally {
      scanning.set(false);
    }
  }

  const entrance = contentMotion();
  return (
    <View class="flex-1 bg-background text-foreground" style={entrance}>
      <View class="w-full px-8 py-3 border-b border-border flex-row items-center justify-between">
        <NexusBrand />
        <Button
          style={transition()}
          label={t("common.settings")}
          icon="settings"
          variant="ghost"
          size="sm"
          onPress={props.onOpenSettings}
        />
      </View>

      <Scroll class="flex-1" smoothWheel>
        <View class="w-full max-w-2xl self-center px-8 py-12 gap-6">
          <View class="flex-row flex-wrap items-center justify-between gap-4">
            <View class="gap-1 flex-1 min-w-0">
              <Text class="text-foreground font-semibold text-2xl">{t("source.choose")}</Text>
              <Text class="text-muted-foreground text-xs">{t("source.intro")}</Text>
            </View>

            <View class="flex-row items-center gap-2 shrink-0">
              <Button
                style={transition()}
                label={scanning() ? t("source.scanning") : t("source.scan")}
                icon="search"
                variant="outline"
                size="sm"
                disabled={scanning()}
                onPress={() => void handleLanScan()}
              />
              <Button
                style={transition()}
                label={t("source.add")}
                icon="plus"
                variant="default"
                size="sm"
                onPress={() => props.onAddServer()}
              />
            </View>
          </View>

          <Separator />

          <ServerCardList
            onSwitched={props.onConnected}
            onEditServer={props.onEditServer}
          />

          {discoveredServers().length > 0 ? (
            <View class="gap-2.5">
              <Text class="text-muted-foreground font-medium text-xs">{t("source.nearby")}</Text>
              {discoveredServers().map((item) => {
                const itemKind = resolveServerKind(item.kind);
                return (
                  <View class="rounded-lg border border-border bg-card px-4 py-3 flex-row items-center justify-between gap-3">
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <Text class="text-foreground font-medium text-sm min-w-0 line-clamp-1">
                        {item.name}
                      </Text>
                      <Badge
                        class="rounded-sm"
                        label={
                          itemKind === "jellyfin"
                            ? t("source.typeJellyfin")
                            : t("source.typeEmby")
                        }
                        variant="outline"
                      />
                    </View>
                    <Button
                      style={transition()}
                      label={t("source.connect")}
                      size="sm"
                      variant="outline"
                      onPress={() =>
                        props.onAddServer({ url: item.address, name: item.name, kind: itemKind })
                      }
                    />
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      </Scroll>
    </View>
  );
}
