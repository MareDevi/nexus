import { transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { signal, Text, View } from "nsh";
import { Badge, Button, toast } from "nsh-shadcn";
import {
  activateSavedServer,
  activeServerId,
  removeSavedServer,
  savedServers,
} from "../../lib/emby/store";
import type { EmbyServerConfig } from "../../lib/emby/types";

export interface ServerCardListProps {
  onSwitched: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onAddServer?: () => void;
  onRemovedActive?: () => void;
}

export function ServerCardList(props: ServerCardListProps) {
  const switchingId = signal<string | null>(null);
  const confirmRemoveId = signal<string | null>(null);

  async function handleSwitch(serverId: string) {
    if (switchingId()) return;
    switchingId.set(serverId);
    try {
      if (await activateSavedServer(serverId)) {
        confirmRemoveId.set(null);
        props.onSwitched();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t("source.switchFailed"));
    } finally {
      switchingId.set(null);
    }
  }

  return (
    <View class="gap-3">
      {savedServers().length === 0 ? (
        <View class="py-10 items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-6">
          <Text class="text-foreground font-medium text-sm">{t("source.empty")}</Text>
          <Text class="text-muted-foreground text-xs">{t("source.help")}</Text>
          {props.onAddServer ? (
            <View class="pt-2">
              <Button
                style={transition()}
                label={t("source.add")}
                icon="plus"
                variant="default"
                size="sm"
                onPress={props.onAddServer}
              />
            </View>
          ) : null}
        </View>
      ) : (
        savedServers().map((srv) => {
        const isCurrent = () => activeServerId() === srv.id;
        const isSwitching = () => switchingId() === srv.id;
        const confirming = () => confirmRemoveId() === srv.id;

        return (
          <View
            class={
              isCurrent()
                ? "rounded-lg border border-primary/50 bg-card p-4 gap-3"
                : "rounded-lg border border-border bg-card p-4 gap-3"
            }
          >
            {/* Four-corner card layout (Tip 033): TL name, TR status, BL username (no URL), BR actions */}
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-foreground font-semibold text-sm flex-1 min-w-0 line-clamp-1">
                {srv.name}
              </Text>
              {isCurrent() ? <Badge label={t("source.currentBadge")} variant="default" /> : null}
            </View>

            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-muted-foreground text-xs flex-1 min-w-0 line-clamp-1">
                {srv.username}
              </Text>

              <View class="flex-row items-center gap-1.5 shrink-0">
                {!isCurrent() ? (
                  <Button
                    style={transition()}
                    label={isSwitching() ? t("source.switching") : t("source.switchServer")}
                    size="sm"
                    variant="secondary"
                    disabled={switchingId() !== null}
                    onPress={() => void handleSwitch(srv.id)}
                  />
                ) : null}
                <Button
                  style={transition()}
                  icon="square-pen"
                  size="icon-sm"
                  variant="outline"
                  accessibilityLabel={t("source.editServer")}
                  disabled={switchingId() !== null}
                  onPress={() => props.onEditServer(srv)}
                />
                <Button
                  style={transition()}
                  icon="trash-2"
                  size="icon-sm"
                  variant="ghost"
                  accessibilityLabel={t("source.remove")}
                  disabled={switchingId() !== null}
                  onPress={() => confirmRemoveId.set(confirming() ? null : srv.id)}
                />
              </View>
            </View>

            {confirming() ? (
              <View class="pt-2.5 border-t border-border flex-row items-center justify-between gap-3">
                <Text class="text-xs text-foreground flex-1 min-w-0">
                  {t("source.confirmRemoveTitle", { name: srv.name })}
                </Text>
                <View class="flex-row items-center gap-2 shrink-0">
                  <Button
                    label={t("common.cancel")}
                    size="sm"
                    variant="outline"
                    onPress={() => confirmRemoveId.set(null)}
                  />
                  <Button
                    label={t("source.confirmRemoveAction")}
                    size="sm"
                    variant="destructive"
                    onPress={() => {
                      const wasCurrent = activeServerId() === srv.id;
                      confirmRemoveId.set(null);
                      removeSavedServer(srv.id);
                      if (wasCurrent && !activeServerId()) {
                        props.onRemovedActive?.();
                      }
                    }}
                  />
                </View>
              </View>
            ) : null}
          </View>
        );
      })
      )}
    </View>
  );
}
