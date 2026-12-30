import { MotionDialog } from "../../components/MotionDialog";
import { dialogPanelMotion, shakeMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Scroll, Text, View, signal } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Field,
  FieldLabel,
  Input,
  Select,
  toast,
} from "nsh-shadcn";
import {
  composeServerUrl,
  normalizeServerUrl,
  parseServerAddressInput,
  type ServerProtocol,
} from "../../lib/emby/client";
import {
  connectAndSaveServer,
  discoveredServers,
  scanLanEmbyServers,
  updateSavedServer,
  updateServerRoutes,
} from "../../lib/emby/store";
import {
  resolveServerKind,
  type EmbyServerConfig,
  type MediaServerKind,
  type ServerRoute,
} from "../../lib/emby/types";
import {
  getRouteMetrics,
  normalizeServerRoutes,
  probeServerRoutes,
} from "../../lib/mediabrowser/routes";

const PROTOCOL_ITEMS = [
  { value: "http://", title: "http://" },
  { value: "https://", title: "https://" },
];

export interface AddServerDialogProps {
  open: boolean;
  editingServer?: EmbyServerConfig | null;
  prefill?: { url?: string; name?: string; kind?: MediaServerKind } | null;
  onOpenChange: (open: boolean) => void;
  onConnected: () => void;
}

export function AddServerDialog(props: AddServerDialogProps) {
  const panelMotion = dialogPanelMotion(() => props.open);
  const errorShake = shakeMotion();
  const initialTarget = props.editingServer ?? null;
  const initialParsed = parseServerAddressInput(initialTarget?.url ?? props.prefill?.url ?? "");
  const serverKind = signal<MediaServerKind>(
    initialTarget ? resolveServerKind(initialTarget) : resolveServerKind(props.prefill?.kind),
  );
  const customName = signal(initialTarget?.name ?? props.prefill?.name ?? "");
  const protocol = signal<ServerProtocol>(initialParsed.protocol ?? "http://");
  const serverHost = signal(initialParsed.host);
  const serverPort = signal(initialParsed.port ?? "");
  const username = signal(initialTarget?.username ?? "");
  const password = signal("");
  const showPassword = signal(false);
  const showAddress = signal(!initialTarget);
  const connecting = signal(false);
  const scanning = signal(false);
  const errorText = signal<string | null>(null);
  const confirmDiscard = signal(false);
  const dirty = signal(false);
  const editedRoutes = signal<ServerRoute[]>(
    initialTarget ? normalizeServerRoutes(initialTarget) : [],
  );
  const newRouteName = signal("");
  const newRouteUrl = signal("");
  const newRouteLocal = signal(false);
  const probingRoutes = signal(false);

  function handleAddRoute() {
    const raw = newRouteUrl().trim();
    if (!raw) return;
    try {
      const normalized = normalizeServerUrl(raw);
      const list = editedRoutes();
      if (list.some((r) => r.url === normalized)) {
        newRouteUrl.set("");
        return;
      }
      const id = `route-${Date.now().toString(36)}-${list.length}`;
      const name = newRouteName().trim() || normalized;
      editedRoutes.set([
        ...list,
        {
          id,
          name,
          url: normalized,
          isLocal: newRouteLocal(),
          priority: list.length,
        },
      ]);
      newRouteName.set("");
      newRouteUrl.set("");
      newRouteLocal.set(false);
      dirty.set(true);
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : t("emby.invalidAddress"));
      errorShake.trigger();
    }
  }

  function handleRemoveRoute(routeId: string) {
    const next = editedRoutes().filter((r) => r.id !== routeId);
    if (next.length === 0) return;
    editedRoutes.set(next);
    dirty.set(true);
  }

  async function handleProbeRoutes() {
    if (!props.editingServer || probingRoutes()) return;
    probingRoutes.set(true);
    try {
      await probeServerRoutes({
        ...props.editingServer,
        routes: editedRoutes(),
      });
    } finally {
      probingRoutes.set(false);
    }
  }

  function applyAddressPaste(raw: string, markDirty = true) {
    const parsed = parseServerAddressInput(raw);
    if (parsed.protocol) protocol.set(parsed.protocol);
    if (parsed.port !== undefined) serverPort.set(parsed.port);
    serverHost.set(parsed.host);
    if (markDirty) dirty.set(true);
  }

  function requestClose() {
    if (connecting()) return;
    if (dirty() && !confirmDiscard()) {
      confirmDiscard.set(true);
      return;
    }
    confirmDiscard.set(false);
    dirty.set(false);
    props.onOpenChange(false);
  }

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

  async function handleConnect() {
    if (connecting()) return;
    errorText.set(null);
    confirmDiscard.set(false);
    connecting.set(true);
    try {
      const fullUrl = composeServerUrl(protocol(), serverHost(), serverPort());
      if (props.editingServer) {
        const res = await updateSavedServer(
          props.editingServer.id,
          fullUrl,
          username(),
          password(),
          customName(),
          resolveServerKind(props.editingServer),
        );
        if (editedRoutes().length > 0) {
          const syncedRoutes = editedRoutes().map((r, idx) =>
            idx === 0 ? { ...r, url: res.server.url } : r,
          );
          updateServerRoutes(
            res.server.id,
            syncedRoutes,
            res.server.routeMode ?? "auto",
            res.server.pinnedRouteId,
            resolveServerKind(res.server),
          );
        }
        dirty.set(false);
        props.onOpenChange(false);
        toast(t("source.connected", { name: res.server.name }));
        if (res.switchedActive) props.onConnected();
      } else {
        const server = await connectAndSaveServer(
          fullUrl,
          username(),
          password(),
          customName(),
          serverKind(),
        );
        dirty.set(false);
        props.onOpenChange(false);
        toast(t("source.connected", { name: server.name }));
        props.onConnected();
      }
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : t("source.failed"));
      errorShake.trigger();
    } finally {
      connecting.set(false);
    }
  }

  const isEditing = () => Boolean(props.editingServer);

  return (
    <MotionDialog
      open={props.open}
      label={isEditing() ? t("source.editServer") : t("source.addEmby")}
      description={t("source.hint")}
      onOpenChange={(next) => {
        if (!next) requestClose();
        else props.onOpenChange(true);
      }}
    >
      <View style={{ ...errorShake.style, pointerEvents: "box-none" }} class="w-full items-center">
        <View
          class="w-full sm:max-w-lg max-h-full gap-4 rounded-xl border border-border bg-background p-6 shadow-lg text-foreground"
          style={{ ...panelMotion.style(), pointerEvents: "auto" }}
        >
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-lg font-semibold text-foreground">
              {isEditing() ? t("source.editServer") : t("source.addEmby")}
            </Text>
            <View class="flex-row items-center gap-1.5">
              {!isEditing() ? (
                <Button
                  style={transition()}
                  label={scanning() ? t("source.scanning") : t("source.scan")}
                  icon="search"
                  variant="outline"
                  size="sm"
                  disabled={scanning() || connecting()}
                  onPress={() => void handleLanScan()}
                />
              ) : null}
              <Button
                icon="x"
                size="icon-xs"
                variant="ghost"
                accessibilityLabel={t("common.close")}
                onPress={requestClose}
              />
            </View>
          </View>
          <Text class="text-xs text-muted-foreground">{t("source.hint")}</Text>
        </View>

        <Scroll class="shrink" contentStyle={{ width: "100%" }} smoothWheel>
          <View class="gap-3.5 py-1">
            {errorText() ? (
              <Alert variant="destructive">
                <AlertDescription>{errorText()}</AlertDescription>
              </Alert>
            ) : null}

            {confirmDiscard() ? (
              <View class="rounded-md border border-border bg-muted/50 p-3 flex-row items-center justify-between gap-3">
                <Text class="text-xs text-foreground flex-1">{t("source.unsavedCloseWarning")}</Text>
                <View class="flex-row items-center gap-2 shrink-0">
                  <Button
                    label={t("source.keepEditing")}
                    size="sm"
                    variant="outline"
                    onPress={() => confirmDiscard.set(false)}
                  />
                  <Button
                    label={t("source.discardChanges")}
                    size="sm"
                    variant="destructive"
                    onPress={() => {
                      confirmDiscard.set(false);
                      dirty.set(false);
                      props.onOpenChange(false);
                    }}
                  />
                </View>
              </View>
            ) : null}

            {!isEditing() && discoveredServers().length > 0 ? (
              <View class="rounded-md bg-muted/40 p-3 gap-2">
                <Text class="text-xs font-medium text-muted-foreground">{t("source.nearby")}</Text>
                <View class="flex-row flex-wrap gap-2">
                  {discoveredServers().map((item) => {
                    const itemKind = resolveServerKind(item.kind);
                    const kindLabel =
                      itemKind === "jellyfin" ? t("source.typeJellyfin") : t("source.typeEmby");
                    return (
                      <Button
                        style={transition()}
                        label={`${item.name} · ${kindLabel}`}
                        icon="cloud"
                        size="sm"
                        variant="outline"
                        onPress={() => {
                          serverKind.set(itemKind);
                          customName.set(item.name);
                          applyAddressPaste(item.address, true);
                          showAddress.set(true);
                        }}
                      />
                    );
                  })}
                </View>
              </View>
            ) : null}

            <Field>
              <FieldLabel label={t("source.serverType")} />
              {isEditing() ? (
                <View class="flex-row items-center">
                  <Badge
                    class="rounded-sm"
                    label={
                      serverKind() === "jellyfin"
                        ? t("source.typeJellyfin")
                        : t("source.typeEmby")
                    }
                    variant="secondary"
                  />
                </View>
              ) : (
                <View class="flex-row items-center gap-2">
                  <Button
                    style={transition()}
                    class="flex-1"
                    label={t("source.typeEmby")}
                    size="sm"
                    variant={serverKind() === "emby" ? "default" : "outline"}
                    onPress={() => {
                      serverKind.set("emby");
                      dirty.set(true);
                    }}
                  />
                  <Button
                    style={transition()}
                    class="flex-1"
                    label={t("source.typeJellyfin")}
                    size="sm"
                    variant={serverKind() === "jellyfin" ? "default" : "outline"}
                    onPress={() => {
                      serverKind.set("jellyfin");
                      dirty.set(true);
                    }}
                  />
                </View>
              )}
            </Field>

            <Field>
              <FieldLabel label={t("source.name")} />
              <Input
                value={customName()}
                placeholder={t("source.defaultName")}
                onChange={(e) => {
                  customName.set(e.value);
                  dirty.set(true);
                }}
              />
            </Field>

            <Field>
              <View class="flex-row items-center justify-between gap-2">
                <FieldLabel label={t("source.address")} />
                {isEditing() ? (
                  <Button
                    style={transition()}
                    icon={showAddress() ? "eye-off" : "eye"}
                    label={showAddress() ? t("source.hideAddress") : t("source.showAddress")}
                    variant="ghost"
                    size="sm"
                    onPress={() => showAddress.set(!showAddress())}
                  />
                ) : null}
              </View>

              {showAddress() ? (
                <View class="flex-row items-center gap-2">
                  <View class="w-28 shrink-0">
                    <Select
                      items={PROTOCOL_ITEMS}
                      value={protocol()}
                      accessibilityLabel={t("source.protocol")}
                      onValueChange={(e) => {
                        if (e.value === "http://" || e.value === "https://") {
                          protocol.set(e.value);
                          dirty.set(true);
                        }
                      }}
                    />
                  </View>
                  <View class="flex-1 min-w-0">
                    <Input
                      value={serverHost()}
                      placeholder={t("source.url")}
                      type="url"
                      onChange={(e) => applyAddressPaste(e.value, true)}
                    />
                  </View>
                  <View class="w-24 shrink-0">
                    <Input
                      value={serverPort()}
                      placeholder={t("source.port")}
                      type="number"
                      onChange={(e) => {
                        serverPort.set(e.value);
                        dirty.set(true);
                      }}
                    />
                  </View>
                </View>
              ) : (
                <View class="rounded-md border border-border bg-muted/40 px-3 py-2.5 flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground flex-1 min-w-0">
                    {t("source.addressHiddenHint")}
                  </Text>
                </View>
              )}
            </Field>

            <Field>
              <FieldLabel label={t("source.username")} />
              <Input
                value={username()}
                placeholder={t("source.userHint")}
                onChange={(e) => {
                  username.set(e.value);
                  dirty.set(true);
                }}
              />
            </Field>

            <Field>
              <FieldLabel label={t("source.password")} />
              <View class="flex-row items-center gap-2">
                <View class="flex-1 min-w-0">
                  <Input
                    value={password()}
                    placeholder={t("source.passwordHint")}
                    type={showPassword() ? "text" : "password"}
                    onChange={(e) => {
                      password.set(e.value);
                      dirty.set(true);
                    }}
                    onSubmit={() => void handleConnect()}
                  />
                </View>
                <Button
                  style={transition()}
                  icon={showPassword() ? "eye-off" : "eye"}
                  variant="outline"
                  size="icon"
                  accessibilityLabel={showPassword() ? t("source.hide") : t("source.show")}
                  onPress={() => showPassword.set(!showPassword())}
                />
              </View>
            </Field>

            {isEditing() ? (
              <Field>
                <View class="flex-row items-center justify-between gap-2">
                  <FieldLabel label={t("routes.sectionTitle")} />
                  <Button
                    style={transition()}
                    label={probingRoutes() ? t("routes.probing") : t("routes.probeAll")}
                    size="xs"
                    variant="outline"
                    disabled={probingRoutes() || editedRoutes().length === 0}
                    onPress={() => void handleProbeRoutes()}
                  />
                </View>
                <Text class="text-xs text-muted-foreground">{t("routes.sectionHint")}</Text>
                <View class="gap-1.5">
                  {editedRoutes().map((route, idx) => {
                    const metrics = props.editingServer
                      ? getRouteMetrics(props.editingServer.id, route.id)
                      : null;
                    const statusLabel = metrics?.lastError
                      ? t("routes.unreachable")
                      : typeof metrics?.apiLatencyMs === "number"
                        ? `${metrics.apiLatencyMs}ms`
                        : t("routes.noLatency");
                    return (
                      <View
                        class="flex-row items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
                      >
                        <View class="flex-1 min-w-0 gap-0.5">
                          <View class="flex-row items-center gap-1.5">
                            <Text class="text-xs font-medium text-foreground truncate">
                              {route.name}
                            </Text>
                            {idx === 0 ? (
                              <Badge class="rounded-sm" variant="secondary" label={t("routes.primaryBadge")} />
                            ) : null}
                            {route.isLocal ? (
                              <Badge class="rounded-sm" variant="outline" label={t("routes.lanBadge")} />
                            ) : null}
                          </View>
                          <Text class="text-xs text-muted-foreground truncate">
                            {route.url}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1.5 shrink-0">
                          <Text class="text-xs text-muted-foreground tabular-nums">
                            {statusLabel}
                          </Text>
                          {idx > 0 ? (
                            <Button
                              icon="x"
                              size="icon-xs"
                              variant="ghost"
                              accessibilityLabel={t("common.close")}
                              onPress={() => handleRemoveRoute(route.id)}
                            />
                          ) : null}
                        </View>
                      </View>
                    );
                  })}
                </View>
                <View class="flex-row items-center gap-2 pt-1">
                  <View class="w-32 shrink-0">
                    <Input
                      value={newRouteName()}
                      placeholder={t("routes.routeName")}
                      onChange={(e) => newRouteName.set(e.value)}
                    />
                  </View>
                  <View class="flex-1 min-w-0">
                    <Input
                      value={newRouteUrl()}
                      placeholder={t("routes.routeUrl")}
                      type="url"
                      onChange={(e) => newRouteUrl.set(e.value)}
                      onSubmit={handleAddRoute}
                    />
                  </View>
                  <Button
                    style={transition()}
                    label={t("routes.lanBadge")}
                    size="sm"
                    variant={newRouteLocal() ? "secondary" : "outline"}
                    onPress={() => newRouteLocal.set(!newRouteLocal())}
                  />
                  <Button
                    style={transition()}
                    label={t("routes.addRoute")}
                    size="sm"
                    variant="outline"
                    onPress={handleAddRoute}
                  />
                </View>
              </Field>
            ) : null}
          </View>
        </Scroll>

        <View class="flex-row justify-end gap-2">
          <Button
            style={transition()}
            label={t("common.cancel")}
            variant="outline"
            disabled={connecting()}
            onPress={requestClose}
          />
          <Button
            style={transition()}
            label={connecting() ? t("source.connecting") : isEditing() ? t("source.saveServer") : t("source.submit")}
            icon={isEditing() ? "check" : "plus"}
            variant="default"
            disabled={connecting()}
            onPress={() => void handleConnect()}
          />
        </View>
      </View>
      </View>
    </MotionDialog>
  );
}
