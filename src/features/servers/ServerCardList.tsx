import { transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { signal, Text, View } from "nsh";
import { Badge, Button, toast } from "nsh-shadcn";
import {
  activateSavedServer,
  activeServerRef,
  isServerActive,
  removeSavedServer,
  savedServers,
} from "../../lib/emby/store";
import {
  resolveServerKind,
  type EmbyServerConfig,
  type MediaServerKind,
} from "../../lib/emby/types";

export interface ServerCardListProps {
  onSwitched: () => void;
  onEditServer: (server: EmbyServerConfig) => void;
  onAddServer?: () => void;
  onRemovedActive?: () => void;
}

export function ServerCardList(props: ServerCardListProps) {
  const switchingKey = signal<string | null>(null);
  const confirmRemoveKey = signal<string | null>(null);

  async function handleSwitch(serverId: string, kind: MediaServerKind) {
    const key = `${kind}:${serverId}`;
    if (switchingKey()) return;
    switchingKey.set(key);
    try {
      if (await activateSavedServer(serverId, kind)) {
        confirmRemoveKey.set(null);
        props.onSwitched();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t("source.switchFailed"));
    } finally {
      switchingKey.set(null);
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
        const srvKind = resolveServerKind(srv);
        const srvKey = `${srvKind}:${srv.id}`;
        const isCurrent = () => isServerActive(srv);
        const isSwitching = () => switchingKey() === srvKey;
        const confirming = () => confirmRemoveKey() === srvKey;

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
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <Text class="text-foreground font-semibold text-sm min-w-0 line-clamp-1">
                  {srv.name}
                </Text>
                <Badge
                  class="rounded-sm"
                  label={srvKind === "jellyfin" ? t("source.typeJellyfin") : t("source.typeEmby")}
                  variant="outline"
                />
              </View>
              {isCurrent() ? (
                <Badge class="rounded-sm" label={t("source.currentBadge")} variant="default" />
              ) : null}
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
                    disabled={switchingKey() !== null}
                    onPress={() => void handleSwitch(srv.id, srvKind)}
                  />
                ) : null}
                <Button
                  style={transition()}
                  icon="square-pen"
                  size="icon-sm"
                  variant="outline"
                  accessibilityLabel={t("source.editServer")}
                  disabled={switchingKey() !== null}
                  onPress={() => props.onEditServer(srv)}
                />
                <Button
                  style={transition()}
                  icon="trash-2"
                  size="icon-sm"
                  variant="ghost"
                  accessibilityLabel={t("source.remove")}
                  disabled={switchingKey() !== null}
                  onPress={() => confirmRemoveKey.set(confirming() ? null : srvKey)}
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
                    onPress={() => confirmRemoveKey.set(null)}
                  />
                  <Button
                    label={t("source.confirmRemoveAction")}
                    size="sm"
                    variant="destructive"
                    onPress={() => {
                      const wasCurrent = isServerActive(srv);
                      confirmRemoveKey.set(null);
                      removeSavedServer(srv.id, srvKind);
                      if (wasCurrent && !activeServerRef()) {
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
