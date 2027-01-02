import { effect, Scroll, signal, Text, View } from "nsh";
import { t, type TranslationKey } from "nsh/i18n";
import { Badge, Button, Input, PopoverContent, Separator, Spinner } from "nsh-shadcn";
import type { DanDanPlayMatchCandidate, DanmakuErrorKind } from "./danmaku/dandanplay";
import {
  bindAndLoadDanmakuEpisode,
  danmakuOffsetSec,
  danmakuPrefs,
  danmakuSearchError,
  danmakuSearchLoading,
  danmakuSearchResults,
  danmakuSession,
  loadDanmakuForWork,
  resetDanmakuBinding,
  retryDanmakuLoad,
  searchDanDanPlayForUi,
  setDanmakuItemOffset,
  updateDanmakuPrefs,
  type DanmakuWorkItem,
} from "./danmaku/store";

export interface DanmakuPopoverProps {
  item: DanmakuWorkItem | null;
  sourceId: string | null;
  durationSeconds: number;
}

const AREA_OPTIONS: ReadonlyArray<{ ratio: number; labelKey: TranslationKey }> = [
  { ratio: 0.25, labelKey: "danmaku.areaQuarter" },
  { ratio: 0.5, labelKey: "danmaku.areaHalf" },
  { ratio: 1.0, labelKey: "danmaku.areaFull" },
];

const OPACITY_STEPS: readonly number[] = [0.4, 0.6, 0.8, 0.88, 1.0];
const FONT_SCALE_STEPS: readonly number[] = [0.75, 1.0, 1.25, 1.5];
const SPEED_OPTIONS: ReadonlyArray<{ pxPerSec: number; labelKey: TranslationKey }> = [
  { pxPerSec: 160, labelKey: "danmaku.speedSlow" },
  { pxPerSec: 220, labelKey: "danmaku.speedNormal" },
  { pxPerSec: 300, labelKey: "danmaku.speedFast" },
];
const MAX_ON_SCREEN_STEPS: readonly number[] = [40, 80, 120, 200];
const SEARCH_PAGE_SIZE = 20;

function formatErrorByKind(kind: DanmakuErrorKind): string {
  switch (kind) {
    case "unconfigured":
      return t("danmaku.errorUnconfigured");
    case "auth_failed":
      return t("danmaku.errorAuthFailed");
    case "service_error":
      return t("danmaku.errorService");
    case "network_error":
      return t("danmaku.errorNetwork");
    case "invalid_response":
      return t("danmaku.errorInvalidResponse");
  }
}

function formatOffsetLabel(sec: number): string {
  const rounded = Math.round(sec * 10) / 10;
  if (rounded === 0) return "0.0s";
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)}s`;
}

export function DanmakuPopover(props: DanmakuPopoverProps) {
  const pendingPrivacyConsent = signal<boolean>(false);
  const searchMode = signal<boolean>(false);
  const searchQuery = signal<string>("");
  const searchEpisode = signal<string>("");
  const searchSubmitted = signal<boolean>(false);
  const visibleCount = signal<number>(SEARCH_PAGE_SIZE);
  const keywordDraft = signal<string>("");

  let lastWorkKey: string | null = null;
  effect(() => {
    const key = props.sourceId && props.item ? `${props.sourceId}:${props.item.Id}` : null;
    if (lastWorkKey !== null && key !== lastWorkKey) {
      searchMode.set(false);
      pendingPrivacyConsent.set(false);
      searchSubmitted.set(false);
    }
    lastWorkKey = key;
  });

  function handleToggleEnable() {
    const prefs = danmakuPrefs();
    if (prefs.enabled) {
      pendingPrivacyConsent.set(false);
      updateDanmakuPrefs({ enabled: false });
      return;
    }
    if (!prefs.privacyAcknowledged) {
      pendingPrivacyConsent.set(true);
      return;
    }
    updateDanmakuPrefs({ enabled: true });
  }

  function handleConfirmPrivacy() {
    pendingPrivacyConsent.set(false);
    updateDanmakuPrefs({ privacyAcknowledged: true, enabled: true });
  }

  function openManualSearch() {
    const currentItem = props.item;
    const prefillTitle = currentItem?.SeriesName || currentItem?.Name || "";
    const prefillEp =
      typeof currentItem?.IndexNumber === "number" && currentItem.IndexNumber > 0
        ? String(currentItem.IndexNumber)
        : "";
    searchQuery.set(prefillTitle);
    searchEpisode.set(prefillEp);
    visibleCount.set(SEARCH_PAGE_SIZE);
    searchSubmitted.set(false);
    searchMode.set(true);

    const session = danmakuSession();
    const skipAutoRun =
      session.status === "error" &&
      (session.kind === "auth_failed" || session.kind === "unconfigured");
    if (prefillTitle.trim() && !skipAutoRun) {
      void runManualSearch(prefillTitle, prefillEp);
    }
  }

  async function runManualSearch(queryOverride?: string, epOverride?: string) {
    const query = (queryOverride ?? searchQuery()).trim();
    const epRaw = (epOverride ?? searchEpisode()).trim();
    if (!query) return;
    const parsedEp = epRaw ? Number.parseInt(epRaw, 10) : NaN;
    const epNum = Number.isFinite(parsedEp) && parsedEp > 0 ? parsedEp : undefined;
    visibleCount.set(SEARCH_PAGE_SIZE);
    searchSubmitted.set(true);
    await searchDanDanPlayForUi(query, epNum);
  }

  function handleSelectCandidate(candidate: DanDanPlayMatchCandidate) {
    if (!props.sourceId || !props.item) return;
    searchMode.set(false);
    void bindAndLoadDanmakuEpisode(props.sourceId, props.item.Id, candidate, {
      item: props.item,
    });
  }

  function handleRefresh() {
    if (!props.sourceId || !props.item) return;
    const session = danmakuSession();
    const isManualBound =
      (session.status === "matched" || session.status === "empty") && session.isManual;
    if (!isManualBound && props.durationSeconds <= 0) return;
    void loadDanmakuForWork(props.sourceId, props.item, Math.max(0, props.durationSeconds), {
      forceRefresh: true,
    });
  }

  function handleResetAuto() {
    if (!props.sourceId || !props.item || props.durationSeconds <= 0) return;
    void resetDanmakuBinding(
      props.sourceId,
      props.item.Id,
      props.item,
      props.durationSeconds,
    );
  }

  function handleRetry() {
    if (!props.sourceId || !props.item) return;
    const session = danmakuSession();
    const hasBound = session.status === "error" && Boolean(session.boundEpisode);
    if (!hasBound && props.durationSeconds <= 0) return;
    void retryDanmakuLoad(props.sourceId, props.item, Math.max(0, props.durationSeconds));
  }

  function adjustOffset(delta: number) {
    if (!props.sourceId || !props.item) return;
    const next = Math.max(-30, Math.min(30, Math.round((danmakuOffsetSec() + delta) * 10) / 10));
    setDanmakuItemOffset(props.sourceId, props.item.Id, next);
  }

  function resetOffset() {
    if (!props.sourceId || !props.item) return;
    setDanmakuItemOffset(props.sourceId, props.item.Id, 0);
  }

  function handleAddKeyword() {
    const trimmed = keywordDraft().trim();
    if (!trimmed) return;
    const normalized = trimmed.toLowerCase();
    const current = danmakuPrefs().blockedKeywords;
    if (!current.some((kw) => kw.trim().toLowerCase() === normalized)) {
      updateDanmakuPrefs({ blockedKeywords: [...current, trimmed] });
    }
    keywordDraft.set("");
  }

  function handleRemoveKeyword(keyword: string) {
    const current = danmakuPrefs().blockedKeywords;
    updateDanmakuPrefs({ blockedKeywords: current.filter((k) => k !== keyword) });
  }

  function renderSessionStatus() {
    const session = danmakuSession();
    const canAct = Boolean(props.sourceId && props.item);
    const canAutoMatch = canAct && props.durationSeconds > 0;

    if (pendingPrivacyConsent()) {
      return (
        <View class="rounded-md bg-muted/40 p-2.5 gap-2">
          <Text class="text-xs font-medium text-foreground">{t("danmaku.privacyTitle")}</Text>
          <Text class="text-xs text-muted-foreground">{t("danmaku.privacyNotice")}</Text>
          <View class="flex-row items-center gap-1.5">
            <Button
              label={t("danmaku.privacyConfirm")}
              size="xs"
              variant="default"
              onPress={handleConfirmPrivacy}
            />
            <Button
              label={t("common.cancel")}
              size="xs"
              variant="outline"
              onPress={() => pendingPrivacyConsent.set(false)}
            />
          </View>
        </View>
      );
    }

    if (!danmakuPrefs().enabled || session.status === "disabled") {
      return (
        <Text class="text-xs text-muted-foreground">{t("danmaku.disabledHint")}</Text>
      );
    }

    switch (session.status) {
      case "idle":
        return (
          <Text class="text-xs text-muted-foreground">{t("danmaku.idleHint")}</Text>
        );
      case "loading":
        return (
          <View class="flex-row items-center gap-2">
            <Spinner />
            <Text class="text-xs text-muted-foreground truncate flex-1">
              {session.boundLabel
                ? t("danmaku.loadingBound", { title: session.boundLabel })
                : t("danmaku.loading")}
            </Text>
          </View>
        );
      case "matched":
        return (
          <View class="gap-1.5">
            <Text class="text-xs text-foreground line-clamp-2">
              {t("danmaku.matched", { title: session.label, count: session.count })}
            </Text>
            <View class="flex-row items-center flex-wrap gap-1.5">
              <Button
                label={t("danmaku.refresh")}
                size="xs"
                variant="outline"
                disabled={session.isManual ? !canAct : !canAutoMatch}
                onPress={handleRefresh}
              />
              <Button
                label={t("danmaku.changeEpisode")}
                size="xs"
                variant="outline"
                disabled={!canAct}
                onPress={openManualSearch}
              />
              {session.isManual ? (
                <Button
                  label={t("danmaku.resetAuto")}
                  size="xs"
                  variant="ghost"
                  disabled={!canAutoMatch}
                  onPress={handleResetAuto}
                />
              ) : null}
            </View>
          </View>
        );
      case "empty":
        return (
          <View class="gap-1.5">
            <Text class="text-xs text-foreground line-clamp-2">{session.label}</Text>
            <Text class="text-xs text-muted-foreground">{t("danmaku.emptyEpisode")}</Text>
            <View class="flex-row items-center flex-wrap gap-1.5">
              <Button
                label={t("danmaku.refresh")}
                size="xs"
                variant="outline"
                disabled={session.isManual ? !canAct : !canAutoMatch}
                onPress={handleRefresh}
              />
              <Button
                label={t("danmaku.changeEpisode")}
                size="xs"
                variant="outline"
                disabled={!canAct}
                onPress={openManualSearch}
              />
              {session.isManual ? (
                <Button
                  label={t("danmaku.resetAuto")}
                  size="xs"
                  variant="ghost"
                  disabled={!canAutoMatch}
                  onPress={handleResetAuto}
                />
              ) : null}
            </View>
          </View>
        );
      case "needs_confirmation":
        return (
          <View class="gap-1.5">
            <Text class="text-xs font-medium text-foreground">
              {t("danmaku.needsConfirmation")}
            </Text>
            <Scroll class="max-h-36" smoothWheel>
              <View class="gap-1">
                {session.candidates.map((cand) => {
                  const label = cand.episodeTitle
                    ? `${cand.animeTitle} · ${cand.episodeTitle}`
                    : cand.animeTitle;
                  return (
                    <Button
                      label={label}
                      size="xs"
                      variant="outline"
                      disabled={!canAct}
                      onPress={() => handleSelectCandidate(cand)}
                    />
                  );
                })}
              </View>
            </Scroll>
            <Button
              label={t("danmaku.manualSearch")}
              size="xs"
              variant="ghost"
              disabled={!canAct}
              onPress={openManualSearch}
            />
          </View>
        );
      case "unmatched":
        return (
          <View class="gap-1.5">
            <Text class="text-xs text-muted-foreground">{t("danmaku.unmatched")}</Text>
            <Button
              label={t("danmaku.manualSearch")}
              size="xs"
              variant="outline"
              disabled={!canAct}
              onPress={openManualSearch}
            />
          </View>
        );
      case "error":
        return (
          <View class="gap-1.5">
            {session.boundEpisode ? (
              <Text class="text-xs text-muted-foreground line-clamp-1">
                {session.boundEpisode.label}
              </Text>
            ) : null}
            <Text class="text-xs text-destructive">{formatErrorByKind(session.kind)}</Text>
            <View class="flex-row items-center flex-wrap gap-1.5">
              <Button
                label={t("danmaku.retry")}
                size="xs"
                variant="outline"
                disabled={session.boundEpisode ? !canAct : !canAutoMatch}
                onPress={handleRetry}
              />
              <Button
                label={t("danmaku.changeEpisode")}
                size="xs"
                variant="outline"
                disabled={!canAct}
                onPress={openManualSearch}
              />
              {session.boundEpisode?.isManual ? (
                <Button
                  label={t("danmaku.resetAuto")}
                  size="xs"
                  variant="ghost"
                  disabled={!canAutoMatch}
                  onPress={handleResetAuto}
                />
              ) : null}
            </View>
          </View>
        );
    }
  }

  function renderSearchView() {
    const results = danmakuSearchResults();
    const visible = visibleCount();
    const shown = results.slice(0, visible);
    const remaining = results.length - shown.length;
    const err = danmakuSearchError();

    return (
      <View class="gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-foreground">{t("danmaku.manualSearchTitle")}</Text>
          <Button
            label={t("common.back")}
            size="xs"
            variant="ghost"
            onPress={() => searchMode.set(false)}
          />
        </View>

        <View class="gap-1.5">
          <Input
            value={searchQuery()}
            placeholder={t("danmaku.searchPlaceholder")}
            onChange={(e) => searchQuery.set(e.value)}
          />
          <View class="flex-row items-center gap-1.5">
            <View class="flex-1 min-w-0">
              <Input
                value={searchEpisode()}
                type="number"
                placeholder={t("danmaku.episodeNumberPlaceholder")}
                onChange={(e) => searchEpisode.set(e.value)}
              />
            </View>
            <Button
              label={t("danmaku.searchAction")}
              size="sm"
              variant="default"
              disabled={danmakuSearchLoading() || !searchQuery().trim()}
              onPress={() => void runManualSearch()}
            />
          </View>
        </View>

        {danmakuSearchLoading() ? (
          <View class="flex-row items-center gap-2 py-2">
            <Spinner />
            <Text class="text-xs text-muted-foreground">{t("danmaku.searching")}</Text>
          </View>
        ) : err ? (
          <Text class="text-xs text-destructive">{formatErrorByKind(err.kind)}</Text>
        ) : results.length > 0 ? (
          <Scroll class="max-h-60" smoothWheel>
            <View class="gap-1">
              {shown.map((cand) => {
                const label = cand.episodeTitle
                  ? `${cand.animeTitle} · ${cand.episodeTitle}`
                  : cand.animeTitle;
                return (
                  <Button
                    label={label}
                    size="xs"
                    variant="ghost"
                    onPress={() => handleSelectCandidate(cand)}
                  />
                );
              })}
              {remaining > 0 ? (
                <Button
                  label={t("danmaku.showMore", { count: remaining })}
                  size="xs"
                  variant="outline"
                  onPress={() => visibleCount.update((c) => c + SEARCH_PAGE_SIZE)}
                />
              ) : null}
            </View>
          </Scroll>
        ) : searchSubmitted() ? (
          <Text class="text-xs text-muted-foreground">{t("danmaku.searchEmpty")}</Text>
        ) : null}
      </View>
    );
  }

  return (
    <PopoverContent class="w-80 p-3 gap-2.5">
      {searchMode() ? (
        renderSearchView()
      ) : (
        <View class="gap-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-foreground">{t("danmaku.label")}</Text>
            <Button
              label={danmakuPrefs().enabled ? t("danmaku.enabled") : t("danmaku.disabled")}
              size="xs"
              variant={danmakuPrefs().enabled ? "default" : "outline"}
              onPress={handleToggleEnable}
            />
          </View>

          {renderSessionStatus()}

          <Separator />

          <Scroll class="max-h-72" smoothWheel>
            <View class="gap-2.5 pr-1">
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{t("danmaku.area")}</Text>
                <View class="flex-row items-center flex-wrap gap-1.5">
                  {AREA_OPTIONS.map((opt) => (
                    <Button
                      label={t(opt.labelKey)}
                      size="xs"
                      variant={
                        Math.abs(danmakuPrefs().areaRatio - opt.ratio) < 0.05
                          ? "secondary"
                          : "outline"
                      }
                      onPress={() => updateDanmakuPrefs({ areaRatio: opt.ratio })}
                    />
                  ))}
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{t("danmaku.opacity")}</Text>
                <View class="flex-row items-center flex-wrap gap-1">
                  {OPACITY_STEPS.map((val) => (
                    <Button
                      label={`${Math.round(val * 100)}%`}
                      size="xs"
                      variant={
                        Math.abs(danmakuPrefs().opacity - val) < 0.03 ? "secondary" : "outline"
                      }
                      onPress={() => updateDanmakuPrefs({ opacity: val })}
                    />
                  ))}
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{t("danmaku.fontScale")}</Text>
                <View class="flex-row items-center flex-wrap gap-1">
                  {FONT_SCALE_STEPS.map((scale) => (
                    <Button
                      label={`${scale}×`}
                      size="xs"
                      variant={
                        Math.abs(danmakuPrefs().fontScale - scale) < 0.05
                          ? "secondary"
                          : "outline"
                      }
                      onPress={() => updateDanmakuPrefs({ fontScale: scale })}
                    />
                  ))}
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{t("danmaku.speed")}</Text>
                <View class="flex-row items-center flex-wrap gap-1.5">
                  {SPEED_OPTIONS.map((opt) => (
                    <Button
                      label={t(opt.labelKey)}
                      size="xs"
                      variant={
                        Math.abs(danmakuPrefs().speedPxPerSec - opt.pxPerSec) < 20
                          ? "secondary"
                          : "outline"
                      }
                      onPress={() => updateDanmakuPrefs({ speedPxPerSec: opt.pxPerSec })}
                    />
                  ))}
                </View>
              </View>

              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">{t("danmaku.maxOnScreen")}</Text>
                <View class="flex-row items-center flex-wrap gap-1">
                  {MAX_ON_SCREEN_STEPS.map((count) => (
                    <Button
                      label={String(count)}
                      size="xs"
                      variant={danmakuPrefs().maxOnScreen === count ? "secondary" : "outline"}
                      onPress={() => updateDanmakuPrefs({ maxOnScreen: count })}
                    />
                  ))}
                </View>
              </View>

              <View class="gap-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">{t("danmaku.offset")}</Text>
                  <Badge class="rounded-sm tabular-nums" label={formatOffsetLabel(danmakuOffsetSec())} variant="secondary" />
                </View>
                <View class="flex-row items-center flex-wrap gap-1">
                  <Button
                    label="-1s"
                    size="xs"
                    variant="outline"
                    disabled={!props.sourceId || !props.item}
                    onPress={() => adjustOffset(-1)}
                  />
                  <Button
                    label="-0.5s"
                    size="xs"
                    variant="outline"
                    disabled={!props.sourceId || !props.item}
                    onPress={() => adjustOffset(-0.5)}
                  />
                  <Button
                    label="0"
                    size="xs"
                    variant={danmakuOffsetSec() === 0 ? "secondary" : "outline"}
                    disabled={!props.sourceId || !props.item}
                    onPress={resetOffset}
                  />
                  <Button
                    label="+0.5s"
                    size="xs"
                    variant="outline"
                    disabled={!props.sourceId || !props.item}
                    onPress={() => adjustOffset(0.5)}
                  />
                  <Button
                    label="+1s"
                    size="xs"
                    variant="outline"
                    disabled={!props.sourceId || !props.item}
                    onPress={() => adjustOffset(1)}
                  />
                </View>
              </View>

              <View class="gap-1.5">
                <Text class="text-xs text-muted-foreground">{t("danmaku.blockedKeywords")}</Text>
                <View class="flex-row items-center gap-1.5">
                  <View class="flex-1 min-w-0">
                    <Input
                      value={keywordDraft()}
                      placeholder={t("danmaku.keywordPlaceholder")}
                      onChange={(e) => keywordDraft.set(e.value)}
                    />
                  </View>
                  <Button
                    label={t("danmaku.addKeyword")}
                    size="xs"
                    variant="outline"
                    disabled={!keywordDraft().trim()}
                    onPress={handleAddKeyword}
                  />
                </View>
                {danmakuPrefs().blockedKeywords.length > 0 ? (
                  <View class="flex-row items-center flex-wrap gap-1">
                    {danmakuPrefs().blockedKeywords.map((kw) => (
                      <Button
                        label={`${kw} ×`}
                        size="xs"
                        variant="secondary"
                        onPress={() => handleRemoveKeyword(kw)}
                      />
                    ))}
                  </View>
                ) : null}
              </View>
            </View>
          </Scroll>
        </View>
      )}
    </PopoverContent>
  );
}
