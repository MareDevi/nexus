import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Input, toast } from "nsh-shadcn";
import {
  clearDanmakuCredentials,
  DEFAULT_DANMAKU_API_HOST,
  getDanmakuApiHosts,
  getDanmakuCredentialStatus,
  setDanmakuApiHosts,
  setDanmakuCredentials,
  type DanmakuCredentialStatus,
} from "../../player/danmaku/dandanplay";
import { clearDanmakuContentCache } from "../../player/danmaku/store";

export function DanmakuSection() {
  const danmakuCredStatus = signal<DanmakuCredentialStatus>(getDanmakuCredentialStatus());
  const danmakuAppIdDraft = signal<string>("");
  const danmakuAppSecretDraft = signal<string>("");
  const danmakuCredError = signal<string | null>(null);
  const danmakuApiHosts = signal<string[]>(getDanmakuApiHosts());
  const danmakuApiHostDraft = signal<string>("");
  const danmakuApiHostsError = signal<string | null>(null);

  function commitDanmakuApiHosts(nextHosts: string[], resetToast = false) {
    const res = setDanmakuApiHosts(nextHosts);
    if (!res.ok) {
      const msg = res.error || t("danmaku.apiHostsSaveFailed");
      danmakuApiHostsError.set(msg);
      toast(msg);
      return false;
    }
    danmakuApiHosts.set(res.hosts);
    danmakuApiHostsError.set(null);
    clearDanmakuContentCache();
    toast(resetToast ? t("danmaku.apiHostsResetToast") : t("danmaku.apiHostsSavedToast"));
    return true;
  }

  function handleAddDanmakuApiHost() {
    const draft = danmakuApiHostDraft().trim();
    if (draft && commitDanmakuApiHosts([...danmakuApiHosts(), draft])) {
      danmakuApiHostDraft.set("");
    }
  }

  function handleMoveDanmakuApiHostUp(index: number) {
    if (index <= 0) return;
    const list = [...danmakuApiHosts()];
    const item = list[index];
    if (!item) return;
    list.splice(index, 1);
    list.splice(index - 1, 0, item);
    commitDanmakuApiHosts(list);
  }

  function handleRemoveDanmakuApiHost(index: number) {
    const list = danmakuApiHosts().filter((_, idx) => idx !== index);
    commitDanmakuApiHosts(list, list.length === 0);
  }

  function handleResetDanmakuApiHosts() {
    commitDanmakuApiHosts([], true);
  }

  function handleSaveDanmakuCredentials() {
    const appId = danmakuAppIdDraft().trim();
    const appSecret = danmakuAppSecretDraft().trim();
    if (!appId || !appSecret) return;
    const res = setDanmakuCredentials(appId, appSecret);
    if (res.ok) {
      danmakuAppIdDraft.set("");
      danmakuAppSecretDraft.set("");
      danmakuCredError.set(null);
      danmakuCredStatus.set(getDanmakuCredentialStatus());
      clearDanmakuContentCache();
      toast(
        res.usesFallback
          ? t("danmaku.credSavedFallbackToast")
          : t("danmaku.credSavedToast"),
      );
    } else {
      const msg = res.error || t("danmaku.credSaveFailed");
      danmakuCredError.set(msg);
      toast(msg);
    }
  }

  function handleClearDanmakuCredentials() {
    if (clearDanmakuCredentials()) {
      danmakuCredError.set(null);
      danmakuCredStatus.set(getDanmakuCredentialStatus());
      clearDanmakuContentCache();
      toast(t("danmaku.credClearedToast"));
    } else {
      const msg = t("danmaku.credClearFailed");
      danmakuCredError.set(msg);
      toast(msg);
    }
  }

  return (
    <View class="gap-6">
      <View class="gap-1">
        <View class="flex-row items-center gap-2 flex-wrap">
          <Text class="text-foreground font-semibold text-xl">{t("settings.navDanmaku")}</Text>
          {(() => {
            const status = danmakuCredStatus();
            const label =
              status.source === "builtin"
                ? t("danmaku.credStatusBuiltin")
                : status.source === "user"
                  ? t("danmaku.credStatusUser", { preview: status.appIdPreview ?? "" })
                  : t("danmaku.credStatusNone");
            const variant =
              status.source === "user"
                ? "default"
                : status.source === "builtin"
                  ? "secondary"
                  : "outline";
            return <Badge class="rounded-sm" label={label} variant={variant} />;
          })()}
        </View>
        <Text class="text-muted-foreground text-xs">{t("danmaku.settingsHint")}</Text>
        {danmakuCredStatus().usesFallback ? (
          <Text class="text-destructive text-xs">{t("danmaku.credFallbackWarning")}</Text>
        ) : null}
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row gap-2.5 flex-wrap">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-muted-foreground text-xs">{t("danmaku.appIdLabel")}</Text>
            <Input
              value={danmakuAppIdDraft()}
              placeholder={t("danmaku.appIdPlaceholder")}
              onChange={(e) => danmakuAppIdDraft.set(e.value)}
            />
          </View>
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-muted-foreground text-xs">{t("danmaku.appSecretLabel")}</Text>
            <Input
              value={danmakuAppSecretDraft()}
              type="password"
              placeholder={t("danmaku.appSecretPlaceholder")}
              onChange={(e) => danmakuAppSecretDraft.set(e.value)}
            />
          </View>
        </View>

        {danmakuCredError() ? (
          <Text class="text-destructive text-xs">{danmakuCredError()}</Text>
        ) : null}

        <View class="flex-row items-center gap-2 flex-wrap">
          <Button
            label={t("danmaku.saveCredentials")}
            size="sm"
            variant="outline"
            disabled={!danmakuAppIdDraft().trim() || !danmakuAppSecretDraft().trim()}
            onPress={handleSaveDanmakuCredentials}
          />
          {danmakuCredStatus().source === "user" ? (
            <Button
              label={t("danmaku.clearCredentials")}
              size="sm"
              variant="ghost"
              onPress={handleClearDanmakuCredentials}
            />
          ) : null}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-2.5">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <Text class="text-foreground text-sm font-medium">{t("danmaku.apiHostsTitle")}</Text>
          {!(
            danmakuApiHosts().length === 1 &&
            danmakuApiHosts()[0] === DEFAULT_DANMAKU_API_HOST
          ) ? (
            <Button
              label={t("danmaku.resetApiHosts")}
              size="xs"
              variant="ghost"
              onPress={handleResetDanmakuApiHosts}
            />
          ) : null}
        </View>
        <Text class="text-muted-foreground text-xs">{t("danmaku.apiHostsHint")}</Text>

        <View class="gap-1">
          {danmakuApiHosts().map((host, idx) => (
            <View class="flex-row items-center justify-between gap-2 py-2 border-b border-border/50">
              <View class="flex-row items-center gap-2 flex-1 min-w-0">
                <Text class="text-foreground text-xs font-mono truncate">{host}</Text>
                {idx === 0 ? (
                  <Text class="text-muted-foreground text-xs shrink-0">
                    {`(${t("danmaku.apiHostPrimary")})`}
                  </Text>
                ) : null}
              </View>
              <View class="flex-row items-center gap-1">
                {idx > 0 ? (
                  <Button
                    label={t("danmaku.apiHostMoveUp")}
                    size="xs"
                    variant="ghost"
                    onPress={() => handleMoveDanmakuApiHostUp(idx)}
                  />
                ) : null}
                {danmakuApiHosts().length > 1 || host !== DEFAULT_DANMAKU_API_HOST ? (
                  <Button
                    label={t("danmaku.apiHostRemove")}
                    size="xs"
                    variant="ghost"
                    onPress={() => handleRemoveDanmakuApiHost(idx)}
                  />
                ) : null}
              </View>
            </View>
          ))}
        </View>

        <View class="flex-row items-center gap-2 pt-1">
          <View class="flex-1 min-w-0">
            <Input
              value={danmakuApiHostDraft()}
              placeholder={t("danmaku.apiHostPlaceholder")}
              onChange={(e) => danmakuApiHostDraft.set(e.value)}
            />
          </View>
          <Button
            label={t("danmaku.addApiHost")}
            size="sm"
            variant="outline"
            disabled={!danmakuApiHostDraft().trim() || danmakuApiHosts().length >= 10}
            onPress={handleAddDanmakuApiHost}
          />
        </View>

        {danmakuApiHostsError() ? (
          <Text class="text-destructive text-xs">{danmakuApiHostsError()}</Text>
        ) : null}
      </View>

      <View class="border-t border-border/70 pt-5 gap-1">
        <View class="flex-row items-center justify-between gap-3 flex-wrap">
          <Text class="text-foreground text-xs font-medium">{t("danmaku.attributionService")}</Text>
          <Text class="text-muted-foreground text-xs font-mono">www.dandanplay.com</Text>
        </View>
        <Text class="text-muted-foreground text-xs">{t("danmaku.attributionAbout")}</Text>
      </View>
    </View>
  );
}
