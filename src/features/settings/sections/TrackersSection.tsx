import { Clipboard, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Input, Switch, toast } from "nsh-shadcn";
import { getTrackerAdapter, TRACKER_ORDER, type TrackerId } from "../../../lib/trackers/index";
import {
  DEFAULT_SYNC_THRESHOLD_OPTIONS,
  authorizeTrackerWithBrowser,
  cancelTrackerAuthorization,
  discardPendingTrackerData,
  disconnectTracker,
  flushTrackerRetryQueue,
  getTrackerRedirectUri,
  pendingTrackerCounts,
  saveTrackerClientSecret,
  saveTrackerManualToken,
  setTrackerAutoSync,
  setTrackerSyncThreshold,
  trackerAccounts,
  trackerAuthStatus,
  trackerAuthorizingId,
  trackerAutoSyncEnabled,
  trackerAutoSyncThreshold,
  trackerClientSecrets,
  trackerExpired,
  trackerRetryQueue,
  updateTrackerAccountConfig,
} from "../../../lib/trackers/store";

export function TrackersSection() {
  const expandedId = signal<TrackerId | null>(null);
  const manualTokens = signal<Record<TrackerId, string>>({
    bangumi: "",
    anilist: "",
    mal: "",
    trakt: "",
    simkl: "",
  });
  const confirmDiscard = signal(false);
  const retryingTrackers = signal<boolean>(false);

  function setManualTokenDraft(id: TrackerId, value: string) {
    manualTokens.set({ ...manualTokens(), [id]: value });
  }

  async function handleFlushRetryQueue() {
    retryingTrackers.set(true);
    try {
      const res = await flushTrackerRetryQueue();
      if (res.succeeded > 0 && res.remaining === 0) {
        toast(t("settings.retrySynced", { count: res.succeeded }));
      } else if (res.succeeded > 0) {
        toast(t("settings.retryPartial", { count: res.succeeded, remaining: res.remaining }));
      } else {
        toast(t("settings.retryFailed"));
      }
    } finally {
      retryingTrackers.set(false);
    }
  }

  return (
    <View class="gap-6">
      <View class="gap-1">
        <Text class="text-foreground font-semibold text-xl">{t("settings.navTrackers")}</Text>
        <Text class="text-muted-foreground text-xs">{t("settings.trackersDescription")}</Text>
      </View>

      <View class="border-t border-border/70 pt-5 gap-5">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-medium text-sm">{t("settings.autoSyncOnThreshold")}</Text>
            <Text class="text-muted-foreground text-xs">
              {t("settings.autoSyncThresholdHint", { percent: trackerAutoSyncThreshold() })}
            </Text>
          </View>
          <Switch
            checked={trackerAutoSyncEnabled()}
            accessibilityLabel={t("settings.autoSyncOnThreshold")}
            onCheckedChange={(e) => setTrackerAutoSync(e.checked)}
          />
        </View>

        <View class="flex-row items-center justify-between flex-wrap gap-3">
          <Text class="text-foreground font-medium text-sm">{t("settings.autoSyncThreshold")}</Text>
          <View class="flex-row flex-wrap gap-2">
            {DEFAULT_SYNC_THRESHOLD_OPTIONS.map((pct) => (
              <Button
                label={`${pct}%`}
                size="sm"
                variant={trackerAutoSyncThreshold() === pct ? "default" : "outline"}
                onPress={() => setTrackerSyncThreshold(pct)}
              />
            ))}
          </View>
        </View>

        {(() => {
          const { bindings, retries } = pendingTrackerCounts();
          if (!bindings && !retries) return null;
          return (
            <View class="border-t border-border/50 pt-4 gap-2">
              <Text class="text-foreground font-medium text-sm">{t("settings.pendingTrackerRecords")}</Text>
              <Text class="text-muted-foreground text-xs">
                {t("settings.pendingTrackerHint", { bindings, retries })}
              </Text>
              {confirmDiscard() ? (
                <View class="gap-2">
                  <Text class="text-foreground text-xs">{t("settings.discardPendingWarning")}</Text>
                  <View class="flex-row gap-2">
                    <Button
                      label={t("common.cancel")}
                      size="sm"
                      variant="outline"
                      onPress={() => confirmDiscard.set(false)}
                    />
                    <Button
                      label={t("settings.confirmDiscard")}
                      size="sm"
                      variant="destructive"
                      onPress={() => {
                        confirmDiscard.set(false);
                        discardPendingTrackerData();
                      }}
                    />
                  </View>
                </View>
              ) : (
                <Button
                  label={t("settings.discardPending")}
                  size="sm"
                  variant="outline"
                  onPress={() => confirmDiscard.set(true)}
                />
              )}
            </View>
          );
        })()}

        {trackerRetryQueue().length > 0 ? (
          <View class="border-t border-border/50 pt-4 flex-row items-center justify-between gap-3">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-foreground font-medium text-sm">
                {t("settings.retryQueueTitle", { count: trackerRetryQueue().length })}
              </Text>
              <Text class="text-muted-foreground text-xs">
                {t("settings.retryQueueLatest", {
                  title: trackerRetryQueue()[0]?.title,
                  error: trackerRetryQueue()[0]?.lastError ?? t("settings.networkError"),
                })}
              </Text>
            </View>
            <Button
              label={retryingTrackers() ? t("settings.retrying") : t("settings.retryNow")}
              size="sm"
              variant="outline"
              disabled={retryingTrackers()}
              onPress={() => void handleFlushRetryQueue()}
            />
          </View>
        ) : null}
      </View>

      <View class="border-t border-border/70 pt-5 gap-0">
        {TRACKER_ORDER.map((id) => {
          const adapter = getTrackerAdapter(id);
          const cfg = trackerAccounts()[id];
          const connected = trackerAuthStatus()[id];
          const busy = trackerAuthorizingId() === id;
          const tokenDraft = manualTokens()[id];
          const secretVal = trackerClientSecrets()[id];
          const redirectUri = getTrackerRedirectUri(id);
          const isOpen = expandedId() === id || busy;

          return (
            <View class="border-b border-border/50 py-3.5 gap-3">
              <View class="flex-row items-center justify-between gap-3 flex-wrap">
                <View class="flex-row items-center gap-2.5">
                  <Text class="text-foreground font-medium text-sm">{adapter.displayName}</Text>
                  <Badge
                    class="rounded-sm"
                    label={
                      connected
                        ? t("settings.connected")
                        : trackerExpired(id)
                          ? t("settings.expiredReauthorize")
                          : t("settings.unauthorized")
                    }
                    variant={connected ? "default" : "secondary"}
                  />
                </View>

                <View class="flex-row items-center gap-3">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-muted-foreground text-xs">{t("settings.autoSync")}</Text>
                    <Switch
                      checked={cfg.enabled}
                      size="sm"
                      accessibilityLabel={t("settings.enableAutoSyncLabel", { name: adapter.displayName })}
                      onCheckedChange={(e) => updateTrackerAccountConfig(id, { enabled: e.checked })}
                    />
                  </View>
                  <Button
                    label={isOpen ? t("settings.collapse") : t("settings.configure")}
                    size="sm"
                    variant="outline"
                    onPress={() => expandedId.set(isOpen ? null : id)}
                  />
                </View>
              </View>

              {isOpen ? (
                <View class="pl-3 border-l border-border gap-3 pt-1">
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Text class="text-muted-foreground text-xs">
                      {t("settings.redirectUrlHint", { uri: redirectUri })}
                    </Text>
                    <Button
                      icon="copy"
                      size="icon-sm"
                      variant="ghost"
                      accessibilityLabel={t("settings.copyRedirectLabel", { name: adapter.displayName })}
                      onPress={() => {
                        void Clipboard.writeText(redirectUri).then((res) => {
                          toast(
                            res === "failed"
                              ? t("settings.copyRedirectFailed")
                              : t("settings.copyRedirectDone", { name: adapter.displayName }),
                          );
                        });
                      }}
                    />
                  </View>

                  <View class="flex-row gap-2.5">
                    <View class="flex-1 min-w-0 gap-1">
                      <Text class="text-muted-foreground text-xs">{t("settings.clientId")}</Text>
                      <Input
                        value={cfg.clientId}
                        placeholder={t("settings.clientIdPlaceholder", { name: adapter.displayName })}
                        onChange={(e) => updateTrackerAccountConfig(id, { clientId: e.value })}
                      />
                    </View>
                    <View class="flex-1 min-w-0 gap-1">
                      <Text class="text-muted-foreground text-xs">
                        {id === "mal" ? t("settings.clientSecretOptional") : t("settings.clientSecret")}
                      </Text>
                      <Input
                        value={secretVal}
                        type="password"
                        placeholder={t("settings.clientSecretPlaceholder", { name: adapter.displayName })}
                        onChange={(e) => saveTrackerClientSecret(id, e.value)}
                      />
                    </View>
                  </View>

                  <View class="flex-row gap-2.5 items-end">
                    <View class="flex-1 min-w-0 gap-1">
                      <Text class="text-muted-foreground text-xs">{t("settings.manualTokenHint")}</Text>
                      <Input
                        value={tokenDraft}
                        type="password"
                        placeholder={t("settings.manualTokenPlaceholder")}
                        onChange={(e) => setManualTokenDraft(id, e.value)}
                      />
                    </View>
                    <Button
                      label={t("settings.saveToken")}
                      size="sm"
                      variant="outline"
                      disabled={!tokenDraft.trim()}
                      onPress={() => {
                        if (saveTrackerManualToken(id, tokenDraft)) {
                          setManualTokenDraft(id, "");
                        }
                      }}
                    />
                  </View>

                  <View class="flex-row gap-2 flex-wrap">
                    <Button
                      label={busy ? t("settings.waitingBrowserAuth") : t("settings.browserAuth")}
                      size="sm"
                      variant="default"
                      disabled={busy}
                      onPress={() => void authorizeTrackerWithBrowser(id)}
                    />
                    {busy ? (
                      <Button
                        label={t("settings.cancelWaiting")}
                        size="sm"
                        variant="outline"
                        onPress={() => cancelTrackerAuthorization()}
                      />
                    ) : null}
                    {connected || trackerExpired(id) ? (
                      <Button
                        label={t("settings.disconnect")}
                        size="sm"
                        variant="ghost"
                        onPress={() => disconnectTracker(id)}
                      />
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}
