import { MotionPopover } from "./MotionPopover";
import { transition } from "../theme/motion";
import { subscribePageScroll, uiLayout } from "../theme/layout";
import { t } from "nsh/i18n";
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { Badge, Button, PopoverContent, Separator, toast } from "nsh-shadcn";
import { activateSavedServer, isServerActive, savedServers } from "../lib/emby/store";
import { resolveServerKind, type MediaServerKind } from "../lib/emby/types";

export interface ServerMenuProps {
  serverName: string;
  onSwitched: () => void;
  onAddServer: () => void;
}

export function ServerMenu(props: ServerMenuProps) {
  const open = signal(false);
  const switchingKey = signal<string | null>(null);

  const unsubscribeScroll = subscribePageScroll(() => {
    if (open()) open.set(false);
  });
  cleanup(() => unsubscribeScroll());

  async function handleSelect(serverId: string, kind: MediaServerKind) {
    const key = `${kind}:${serverId}`;
    if (switchingKey()) return;
    if (isServerActive({ id: serverId, kind })) {
      open.set(false);
      return;
    }
    switchingKey.set(key);
    try {
      if (await activateSavedServer(serverId, kind)) {
        open.set(false);
        props.onSwitched();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : t("source.switchFailed"));
    } finally {
      switchingKey.set(null);
    }
  }

  return (
    <MotionPopover
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement="bottom"
      align="end"
      offset={uiLayout.serverMenu.offset}
      trigger={
        <View style={{ maxWidth: uiLayout.serverMenu.triggerMaxWidth }} class="min-w-0">
          <Button
            style={transition()}
            label={props.serverName}
            icon="chevron-down"
            variant="ghost"
            size="sm"
            accessibilityLabel={t("source.switchMenuLabel")}
            onPress={() => open.set(!open())}
          />
        </View>
      }
    >
      <PopoverContent class="p-1.5" style={{ width: uiLayout.serverMenu.width }}>
        <View class="gap-1">
          <Scroll style={{ maxHeight: uiLayout.serverMenu.maxListHeight }} smoothWheel>
            <View class="gap-0.5">
              {savedServers().map((srv) => {
                const srvKind = resolveServerKind(srv);
                const srvKey = `${srvKind}:${srv.id}`;
                const isCurrent = () => isServerActive(srv);
                const isBusy = () => switchingKey() === srvKey;
                return (
                  <View
                    focusable
                    onPress={() => void handleSelect(srv.id, srvKind)}
                    class={
                      isCurrent()
                        ? "flex-row items-center justify-between gap-2 rounded-md px-2.5 py-2 bg-secondary"
                        : "flex-row items-center justify-between gap-2 rounded-md px-2.5 py-2 hover:bg-accent"
                    }
                    style={transition("background-color")}
                  >
                    <View class="flex-1 min-w-0 gap-0.5">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Text class="text-sm font-medium text-popover-foreground line-clamp-1">
                          {srv.name}
                        </Text>
                        <Badge
                          label={
                            srvKind === "jellyfin"
                              ? t("source.typeJellyfin")
                              : t("source.typeEmby")
                          }
                          variant="outline"
                        />
                      </View>
                      <Text class="text-xs text-muted-foreground line-clamp-1">
                        {isBusy() ? t("source.switching") : srv.username}
                      </Text>
                    </View>
                    {isCurrent() ? (
                      <Text class="text-primary font-semibold text-sm shrink-0">✓</Text>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </Scroll>

          <Separator />

          <Button
            style={transition()}
            label={t("source.add")}
            icon="plus"
            variant="ghost"
            size="sm"
            onPress={() => {
              open.set(false);
              props.onAddServer();
            }}
          />
        </View>
      </PopoverContent>
    </MotionPopover>
  );
}
