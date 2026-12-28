import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button } from "nsh-shadcn";
import { activeServer, disconnectActiveServer, savedServers } from "../../../lib/emby/store";
import type { EmbyServerConfig } from "../../../lib/emby/types";
import { transition } from "../../../theme/motion";
import { ServerCardList } from "../../servers/ServerCardList";

export interface ServersSectionProps {
  onAddServer: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onServerSwitched: () => void;
  onDisconnected: () => void;
}

export function ServersSection(props: ServersSectionProps) {
  return (
    <View class="gap-6">
      <View class="flex-row flex-wrap items-start justify-between gap-3">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-foreground font-semibold text-xl">{t("settings.serversTitle")}</Text>
          <Text class="text-muted-foreground text-xs">{t("settings.serversDescription")}</Text>
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <Button
            style={transition()}
            label={t("source.add")}
            icon="plus"
            variant="default"
            size="sm"
            onPress={() => props.onAddServer()}
          />
          {activeServer() ? (
            <Button
              style={transition()}
              label={t("settings.disconnectCurrent")}
              variant="outline"
              size="sm"
              onPress={() => {
                if (disconnectActiveServer()) props.onDisconnected();
              }}
            />
          ) : null}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-4">
        <Text class="text-muted-foreground text-xs">
          {t("settings.savedServersCount", { count: savedServers().length })}
        </Text>

        <ServerCardList
          onSwitched={() => props.onServerSwitched()}
          onEditServer={(srv) => props.onEditServer(srv)}
          onAddServer={() => props.onAddServer()}
          onRemovedActive={() => props.onDisconnected()}
        />
      </View>
    </View>
  );
}
