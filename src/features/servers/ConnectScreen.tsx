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
  Separator,
  toast,
} from "nsh-shadcn";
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

export function ConnectScreen(props: ConnectScreenProps) {
  const addDialogOpen = signal(false);
  const serverUrl = signal("");
  const username = signal("");
  const password = signal("");
  const connecting = signal(false);
  const scanning = signal(false);
  const errorText = signal<string | null>(null);

  function openAddDialog(prefillUrl = "") {
    errorText.set(null);
    if (prefillUrl) {
      serverUrl.set(prefillUrl);
    }
    addDialogOpen.set(true);
  }

  async function handleConnect() {
    errorText.set(null);
    connecting.set(true);
    try {
      const server = await connectAndSaveServer(serverUrl(), username(), password());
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
    errorText.set(null);
    connecting.set(true);
    try {
      await activateSavedServer(serverId);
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
    <View class="flex-1 bg-background" style={{ flex: 1 }}>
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
            <View
              class="p-10 rounded-lg border border-border bg-card"
              style={{ alignItems: "center", gap: 8 }}
            >
              <Text class="text-foreground font-medium" style={{ fontSize: 15 }}>
                暂无已保存的服务器
              </Text>
              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                点击右上角「添加服务器」输入 Emby 地址与账号，或先扫描局域网发现本地服务。
              </Text>
            </View>
          ) : (
            <View style={{ gap: 10 }}>
              {savedServers().map((srv) => (
                <View
                  class="p-4 rounded-lg border border-border bg-card"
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
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Button
                      label="进入"
                      size="sm"
                      variant="default"
                      disabled={connecting()}
                      onPress={() => void handleSelectSaved(srv.id)}
                    />
                    <Button
                      icon="trash-2"
                      size="icon-sm"
                      variant="ghost"
                      accessibilityLabel="移除服务器"
                      onPress={() => removeSavedServer(srv.id)}
                    />
                  </View>
                </View>
              ))}
            </View>
          )}

          {discoveredServers().length > 0 ? (
            <View style={{ gap: 10 }}>
              <Text class="text-muted-foreground font-medium" style={{ fontSize: 12 }}>
                局域网发现的服务器
              </Text>
              {discoveredServers().map((item) => (
                <View
                  class="p-3 rounded-lg border border-border bg-card"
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
                    variant="secondary"
                    onPress={() => openAddDialog(item.address)}
                  />
                </View>
              ))}
            </View>
          ) : null}
        </View>
      </Scroll>

      <Dialog open={addDialogOpen()} onOpenChange={(e) => addDialogOpen.set(e.open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle text="添加 Emby 服务器" />
            <DialogDescription text="输入服务器地址与账号，登录凭证将安全保存于系统钥匙串。" />
          </DialogHeader>

          <View style={{ gap: 14, paddingTop: 8, paddingBottom: 8 }}>
            {errorText() ? (
              <Alert variant="destructive">
                <AlertDescription>{errorText()}</AlertDescription>
              </Alert>
            ) : null}

            <Field>
              <FieldLabel label="服务器地址" />
              <Input
                value={serverUrl()}
                placeholder="例如 http://192.168.1.8:8096"
                type="url"
                onChange={(e) => serverUrl.set(e.value)}
              />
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
              <Input
                value={password()}
                placeholder="输入密码（无密码可留空）"
                type="password"
                onChange={(e) => password.set(e.value)}
                onSubmit={() => void handleConnect()}
              />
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
              label={connecting() ? "正在连接…" : "连接并保存"}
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
