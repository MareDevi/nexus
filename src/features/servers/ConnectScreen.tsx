import { Scroll, Text, View, signal } from "nsh";
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
      toast(`已连接到 ${server.name}`);
      props.onConnected();
    } catch (err) {
      errorText.set(err instanceof Error ? err.message : "连接服务器失败");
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
      toast(err instanceof Error ? err.message : "切换服务器失败");
    } finally {
      connecting.set(false);
    }
  }

  function handleLanScan() {
    scanning.set(true);
    try {
      const found = scanLanEmbyServers(600);
      if (found.length === 0) {
        toast("未在局域网内发现 Emby 服务器");
      } else {
        toast(`发现 ${found.length} 台局域网服务器`);
      }
    } finally {
      scanning.set(false);
    }
  }

  return (
    <View class="flex-1 bg-background text-foreground" style={{ flex: 1 }}>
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
          label="设置"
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
                选择服务器
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                选择已保存的 Emby 服务器进入片库，或添加新的服务器连接
              </Text>
            </View>

            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                label={scanning() ? "扫描中…" : "局域网扫描"}
                icon="search"
                variant="outline"
                size="sm"
                disabled={scanning()}
                onPress={handleLanScan}
              />
              <Button
                label="添加服务器"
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
                暂无已保存的服务器
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                点击右上角「添加服务器」输入 Emby 地址与账号，或先扫描局域网发现本地服务。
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
                      label="进入"
                      size="sm"
                      variant="secondary"
                      disabled={connecting()}
                      onPress={() => void handleSelectSaved(srv.id)}
                    />
                    <Button
                      icon="trash-2"
                      size="icon-sm"
                      variant="ghost"
                      accessibilityLabel="移除服务器"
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
                局域网发现的服务器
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
                    label="连接"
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

      <Dialog open={addDialogOpen()} onOpenChange={(e) => addDialogOpen.set(e.open)}>
        <DialogContent class="text-foreground">
          <DialogHeader>
            <DialogTitle text="添加 Emby 服务器" />
            <DialogDescription text="粘贴完整链接可自动识别协议与端口；服务器名称留空将自动从服务端获取。" />
          </DialogHeader>

          <View style={{ gap: 14, paddingTop: 8, paddingBottom: 8 }}>
            {errorText() ? (
              <Alert variant="destructive">
                <AlertDescription>{errorText()}</AlertDescription>
              </Alert>
            ) : null}

            <Field>
              <FieldLabel label="名称（可选）" />
              <Input
                value={customName()}
                placeholder="留空则自动使用 Emby 服务器名称"
                onChange={(e) => customName.set(e.value)}
              />
            </Field>

            <Field>
              <FieldLabel label="服务器地址与端口" />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ width: 108 }}>
                  <Select
                    items={PROTOCOL_ITEMS}
                    value={protocol()}
                    accessibilityLabel="协议"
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
                    placeholder="地址（支持粘贴完整 URL）"
                    type="url"
                    onChange={(e) => applyAddressPaste(e.value)}
                  />
                </View>
                <View style={{ width: 92 }}>
                  <Input
                    value={serverPort()}
                    placeholder="端口"
                    type="number"
                    onChange={(e) => serverPort.set(e.value)}
                  />
                </View>
              </View>
            </Field>

            <Field>
              <FieldLabel label="用户名" />
              <Input
                value={username()}
                placeholder="输入 Emby 用户名"
                onChange={(e) => username.set(e.value)}
              />
            </Field>

            <Field>
              <FieldLabel label="密码" />
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Input
                    value={password()}
                    placeholder="输入密码（无密码可留空）"
                    type={showPassword() ? "text" : "password"}
                    onChange={(e) => password.set(e.value)}
                    onSubmit={() => void handleConnect()}
                  />
                </View>
                <Button
                  icon={showPassword() ? "eye-off" : "eye"}
                  variant="outline"
                  size="icon"
                  accessibilityLabel={showPassword() ? "隐藏密码" : "显示密码"}
                  onPress={() => showPassword.set(!showPassword())}
                />
              </View>
            </Field>
          </View>

          <DialogFooter>
            <Button
              label="取消"
              variant="outline"
              disabled={connecting()}
              onPress={() => addDialogOpen.set(false)}
            />
            <Button
              label={connecting() ? "正在连接…" : "添加并连接"}
              icon="plus"
              variant="default"
              disabled={connecting()}
              onPress={() => void handleConnect()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
