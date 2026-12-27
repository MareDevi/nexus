import { MotionDialog } from "../../components/MotionDialog";
import { contentMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Scroll, Text, View, signal } from "nsh";
import {
  Alert,
  AlertDescription,
  Button,
  Field,
  FieldLabel,
  Input,
  Select,
  Separator,
  toast,
} from "nsh-shadcn";
import {
  composeServerUrl,
  parseServerAddressInput,
  type ServerProtocol,
} from "../../lib/emby/client";
import {
  activateSavedServer,
  connectAndSaveServer,
  discoveredServers,
  removeSavedServer,
  savedServers,
  scanLanEmbyServers,
} from "../../lib/emby/store";

export interface ConnectScreenProps {
  onConnected: () => void;
  onOpenSettings: () => void;
}

const PROTOCOL_ITEMS = [
  { value: "http://", title: "http://" },
  { value: "https://", title: "https://" },
];

export function ConnectScreen(props: ConnectScreenProps) {
  const addDialogOpen = signal(false);
  const customName = signal("");
  const protocol = signal<ServerProtocol>("http://");
  const serverHost = signal("");
  const serverPort = signal("");
  const username = signal("");
  const password = signal("");
  const showPassword = signal(false);
  const connecting = signal(false);
  const scanning = signal(false);
  const errorText = signal<string | null>(null);

  function applyAddressPaste(raw: string) {
    const parsed = parseServerAddressInput(raw);
    if (parsed.protocol) {
      protocol.set(parsed.protocol);
    }
    if (parsed.port !== undefined) {
      serverPort.set(parsed.port);
    }
    serverHost.set(parsed.host);
  }

  function openAddDialog(prefillUrl = "", prefillName = "") {
    errorText.set(null);
    if (prefillName) {
      customName.set(prefillName);
    }
    if (prefillUrl) {
      applyAddressPaste(prefillUrl);
    }
    addDialogOpen.set(true);
  }

  async function handleConnect() {
    if (connecting()) return;
    errorText.set(null);
    connecting.set(true);
    try {
      const fullUrl = composeServerUrl(protocol(), serverHost(), serverPort());
      const server = await connectAndSaveServer(fullUrl, username(), password(), customName());
      addDialogOpen.set(false);
      toast(t("source.connected", { name: server.name }));
      props.onConnected();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : t("source.failed"));
    } finally {
      connecting.set(false);
    }
  }

  async function handleSelectSaved(serverId: string) {
    if (connecting()) return;
    errorText.set(null);
    connecting.set(true);
    try {
      if (!await activateSavedServer(serverId)) return;
      props.onConnected();
    } catch (err) {
      toast(err instanceof Error ? err.message : t("source.switchFailed"));
    } finally {
      connecting.set(false);
    }
  }

  function handleLanScan() {
    scanning.set(true);
    try {
      const found = scanLanEmbyServers(600);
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
    <View class="flex-1 bg-background text-foreground" style={{ flex: 1, ...entrance }}>
      <View
        class="w-full px-8 py-3 border-b border-border"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
          Nexus
        </Text>

        <Button
          style={transition()}
          label={t("common.settings")}
          icon="settings"
          variant="ghost"
          size="sm"
          onPress={props.onOpenSettings}
        />
      </View>

      <Scroll style={{ flex: 1 }}>
        <View
          class="px-8 py-12"
          style={{
            maxWidth: 680,
            width: "100%",
            alignSelf: "center",
            gap: 24,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <View style={{ gap: 4 }}>
              <Text class="text-foreground font-semibold" style={{ fontSize: 22 }}>
                {t("source.choose")}
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                {t("source.intro")}
              </Text>
            </View>

            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                style={transition()}
                label={scanning() ? t("source.scanning") : t("source.scan")}
                icon="search"
                variant="outline"
                size="sm"
                disabled={scanning()}
                onPress={handleLanScan}
              />
              <Button
                style={transition()}
                label={t("source.add")}
                icon="plus"
                variant="default"
                size="sm"
                onPress={() => openAddDialog()}
              />
            </View>
          </View>

          <Separator />

          {savedServers().length === 0 ? (
            <View class="py-12" style={{ alignItems: "center", gap: 8 }}>
              <Text class="text-foreground font-medium" style={{ fontSize: 15 }}>
                {t("source.empty")}
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                {t("source.help")}
              </Text>
            </View>
          ) : (
            <View>
              {savedServers().map((srv) => (
                <View
                  class="py-4 border-b border-border"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                  }}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text class="text-foreground font-medium" style={{ fontSize: 14 }}>
                      {srv.name}
                    </Text>
                    <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                      {srv.url} · {srv.username}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Button
                      style={transition()}
                      label={t("source.open")}
                      size="sm"
                      variant="secondary"
                      disabled={connecting()}
                      onPress={() => void handleSelectSaved(srv.id)}
                    />
                    <Button
                      style={transition()}
                      icon="trash-2"
                      size="icon-sm"
                      variant="ghost"
                      accessibilityLabel={t("source.remove")}
                      disabled={connecting()}
                      onPress={() => removeSavedServer(srv.id)}
                    />
                  </View>
                </View>
              ))}
            </View>
          )}

          {discoveredServers().length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text class="text-muted-foreground font-medium" style={{ fontSize: 12 }}>
                {t("source.nearby")}
              </Text>
              {discoveredServers().map((item) => (
                <View
                  class="py-3 border-b border-border"
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <View style={{ gap: 2 }}>
                    <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                      {item.name}
                    </Text>
                    <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                      {item.address}
                    </Text>
                  </View>
                  <Button
                    style={transition()}
                    label={t("source.connect")}
                    size="sm"
                    variant="ghost"
                    onPress={() => openAddDialog(item.address, item.name)}
                  />
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </Scroll>

      <MotionDialog
        open={addDialogOpen()}
        label={t("source.addEmby")}
        description={t("source.hint")}
        onOpenChange={open => addDialogOpen.set(open)}
      >
        <View class="w-full sm:max-w-lg max-h-full gap-4 rounded-lg border border-border bg-background p-6 shadow-lg text-foreground" style={{ pointerEvents: "auto" }}>
          <View class="gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-lg font-semibold">{t("source.addEmby")}</Text>
              <Button icon="x" size="icon-xs" variant="ghost" accessibilityLabel={t("common.close")} onPress={() => addDialogOpen.set(false)} />
            </View>
            <Text class="text-sm text-muted-foreground">{t("source.hint")}</Text>
          </View>

          <Scroll style={{ flexShrink: 1 }} contentStyle={{ width: "100%", gap: 14, paddingTop: 8, paddingBottom: 8 }}>
            {errorText() ? (
              <Alert variant="destructive">
                <AlertDescription>{errorText()}</AlertDescription>
              </Alert>
            ) : null}

            <Field>
              <FieldLabel label={t("source.name")} />
              <Input
                value={customName()}
                placeholder={t("source.defaultName")}
                onChange={(e) => customName.set(e.value)}
              />
            </Field>

            <Field>
              <FieldLabel label={t("source.address")} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ width: 108 }}>
                  <Select
                    items={PROTOCOL_ITEMS}
                    value={protocol()}
                    accessibilityLabel={t("source.protocol")}
                    onValueChange={(e) => {
                      if (e.value === "http://" || e.value === "https://") {
                        protocol.set(e.value);
                      }
                    }}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Input
                    value={serverHost()}
                    placeholder={t("source.url")}
                    type="url"
                    onChange={(e) => applyAddressPaste(e.value)}
                  />
                </View>
                <View style={{ width: 92 }}>
                  <Input
                    value={serverPort()}
                    placeholder={t("source.port")}
                    type="number"
                    onChange={(e) => serverPort.set(e.value)}
                  />
                </View>
              </View>
            </Field>

            <Field>
              <FieldLabel label={t("source.username")} />
              <Input
                value={username()}
                placeholder={t("source.userHint")}
                onChange={(e) => username.set(e.value)}
              />
            </Field>

            <Field>
              <FieldLabel label={t("source.password")} />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Input
                    value={password()}
                    placeholder={t("source.passwordHint")}
                    type={showPassword() ? "text" : "password"}
                    onChange={(e) => password.set(e.value)}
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
          </Scroll>

          <View class="flex-row justify-end gap-2">
            <Button
              style={transition()}
              label={t("common.cancel")}
              variant="outline"
              disabled={connecting()}
              onPress={() => addDialogOpen.set(false)}
            />
            <Button
              style={transition()}
              label={connecting() ? t("source.connecting") : t("source.submit")}
              icon="plus"
              variant="default"
              disabled={connecting()}
              onPress={() => void handleConnect()}
            />
          </View>
        </View>
      </MotionDialog>
    </View>
  );
}
