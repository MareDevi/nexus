import { MotionPopover } from "./MotionPopover";
import { transition } from "../theme/motion";
import { subscribePageScroll, uiLayout } from "../theme/layout";
import { t } from "nsh/i18n";
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { Badge, Button, PopoverContent, Separator, toast } from "nsh-shadcn";
import { activateSavedServer, isServerActive, savedServers } from "../lib/emby/store";
import { multiServerBrowseEnabled } from "../lib/config";
import { effectiveBrowseScope, setBrowseScope } from "../features/media/browseScope";
import { resolveServerKind, type MediaServerKind } from "../lib/emby/types";

export interface ServerMenuProps {
  serverName: string;
  onSwitched: () => void;
  onAddServer: () => void;
}

export function ServerMenu(props: ServerMenuProps) {
  const open = signal(false);
  const switchingKey = signal<string | null>(null);
  const showAllSources = () => multiServerBrowseEnabled() && savedServers().length > 1;
  const isAllScopeActive = () => showAllSources() && effectiveBrowseScope().mode === "all";
  const triggerLabel = () => (isAllScopeActive() ? t("source.allSources") : props.serverName);

  const unsubscribeScroll = subscribePageScroll(() => {
    if (open()) open.set(false);
  });
  cleanup(() => unsubscribeScroll());

  function handleSelectAll() {
    if (switchingKey()) return;
    setBrowseScope({ mode: "all" });
    open.set(false);
    props.onSwitched();
  }

  async function handleSelect(serverId: string, kind: MediaServerKind, userId: string) {
    const key = `${kind}:${serverId}`;
    if (switchingKey()) return;
    const wasAllScope = isAllScopeActive();
    if (isServerActive({ id: serverId, kind })) {
      if (showAllSources()) {
        setBrowseScope({ mode: "source", sourceId: serverId, userId });
      }
      open.set(false);
      if (wasAllScope) {
        props.onSwitched();
      }
      return;
    }
    switchingKey.set(key);
    try {
      if (await activateSavedServer(serverId, kind)) {
        if (showAllSources()) {
          setBrowseScope({ mode: "source", sourceId: serverId, userId });
        }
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
            label={triggerLabel()}
            icon="chevron-down"
            variant="ghost"
            size="sm"
            accessibilityLabel={t("source.switchMenuLabel")}
            onPress={() => open.set(!open())}
          />
        </View>
      }
    >
      <PopoverContent class="p-1" style={{ width: uiLayout.serverMenu.width }}>
        <View class="gap-1">
          <Scroll style={{ maxHeight: uiLayout.serverMenu.maxListHeight }} smoothWheel>
            <View class="gap-1">
              {showAllSources() ? (
                <View
                  focusable
                  onPress={handleSelectAll}
                  class={
                    isAllScopeActive()
                      ? "flex-row items-center justify-between gap-2 rounded-sm px-2 py-2 bg-secondary"
                      : "flex-row items-center justify-between gap-2 rounded-sm px-2 py-2 hover:bg-accent"
                  }
                  style={transition("background-color")}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-sm font-medium text-popover-foreground line-clamp-1">
                      {t("source.allSources")}
                    </Text>
                    <Text class="text-xs text-muted-foreground line-clamp-1">
                      {t("source.allSourcesHint")}
                    </Text>
                  </View>
                  {isAllScopeActive() ? (
                    <Text class="text-primary font-semibold text-sm shrink-0">✓</Text>
                  ) : null}
                </View>
              ) : null}
              {savedServers().map((srv) => {
                const srvKind = resolveServerKind(srv);
                const srvKey = `${srvKind}:${srv.id}`;
                const isCurrent = () => !isAllScopeActive() && isServerActive(srv);
                const isBusy = () => switchingKey() === srvKey;
                return (
                  <View
                    focusable
                    onPress={() => void handleSelect(srv.id, srvKind, srv.userId)}
                    class={
                      isCurrent()
                        ? "flex-row items-center justify-between gap-2 rounded-sm px-2 py-2 bg-secondary"
                        : "flex-row items-center justify-between gap-2 rounded-sm px-2 py-2 hover:bg-accent"
                    }
                    style={transition("background-color")}
                  >
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Text class="text-sm font-medium text-popover-foreground line-clamp-1">
                          {srv.name}
                        </Text>
                        <Badge
                          class="rounded-sm"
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
