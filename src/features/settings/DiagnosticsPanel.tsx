import { transition } from "../../theme/motion";
import { uiLayout } from "../../theme/layout";
import { t, type TranslationKey } from "nsh/i18n";
import { appInfo, cleanup, Clipboard, computed, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { writeFile } from "fs/promises";
import { Button, Input, Switch, toast } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
import { platformName } from "../../lib/platform";
import type { Measurements } from "../../lib/diagnostics";
import { formatPlaybackClock } from "../player/store";

interface Entry {
  id: number;
  at: number;
  sid: string;
  module: string;
  level: string;
  label: string;
  elapsed: number;
  event: Measurements & { code: string };
}

const moduleCodes = ["", "app", "auth", "library", "cache", "playback", "mpv", "progress"] as const;
function moduleLabel(code: string) {
  const known = moduleCodes.find((value) => value === code);
  return known ? t(`diagnostics.${known}`) : t("diagnostics.all");
}

const EVENT_LABEL_KEYS: Record<string, TranslationKey> = {
  "app.start": "diagnostics.event.app_start",
  "app.quit": "diagnostics.event.app_quit",
  "app.gap": "diagnostics.event.app_gap",
  "app.unfinished": "diagnostics.event.app_unfinished",
  "auth.connect": "diagnostics.event.auth_connect",
  "auth.ready": "diagnostics.event.auth_ready",
  "auth.failed": "diagnostics.event.auth_failed",
  "cache.memory": "diagnostics.event.cache_memory",
  "cache.disk": "diagnostics.event.cache_disk",
  "library.search_start": "diagnostics.event.library_search_start",
  "library.search_ready": "diagnostics.event.library_search_ready",
  "library.search_failed": "diagnostics.event.library_search_failed",
  "library.search_stale": "diagnostics.event.library_search_stale",
  "library.search_cancelled": "diagnostics.event.library_search_cancelled",
  "library.detail_start": "diagnostics.event.library_detail_start",
  "library.detail_ready": "diagnostics.event.library_detail_ready",
  "library.detail_failed": "diagnostics.event.library_detail_failed",
  "library.detail_stale": "diagnostics.event.library_detail_stale",
  "library.refresh": "diagnostics.event.library_refresh",
  "library.failed": "diagnostics.event.library_failed",
  "playback.prepare": "diagnostics.event.playback_prepare",
  "playback.info": "diagnostics.event.playback_info",
  "playback.fallback": "diagnostics.event.playback_fallback",
  "playback.failed": "diagnostics.event.playback_failed",
  "mpv.proxy_init_failed": "diagnostics.event.mpv_proxy_init_failed",
  "mpv.proxy_poll_failed": "diagnostics.event.mpv_proxy_poll_failed",
  "mpv.proxy_dispatch_failed": "diagnostics.event.mpv_proxy_dispatch_failed",
  "mpv.proxy_client_failed": "diagnostics.event.mpv_proxy_client_failed",
  "mpv.proxy_listening": "diagnostics.event.mpv_proxy_listening",
  "mpv.proxy_connected": "diagnostics.event.mpv_proxy_connected",
  "mpv.proxy_closed": "diagnostics.event.mpv_proxy_closed",
  "mpv.proxy_viewport": "diagnostics.event.mpv_proxy_viewport",
  "mpv.proxy_frame": "diagnostics.event.mpv_proxy_frame",
  "mpv.load": "diagnostics.event.mpv_load",
  "mpv.loaded": "diagnostics.event.mpv_loaded",
  "mpv.started": "diagnostics.event.mpv_started",
  "mpv.buffer": "diagnostics.event.mpv_buffer",
  "mpv.resume": "diagnostics.event.mpv_resume",
  "mpv.backend_error": "diagnostics.event.mpv_backend_error",
  "mpv.error": "diagnostics.event.mpv_error",
  "mpv.end": "diagnostics.event.mpv_end",
  "progress.start": "diagnostics.event.progress_start",
  "progress.start_failed": "diagnostics.event.progress_start_failed",
  "progress.saved": "diagnostics.event.progress_saved",
  "progress.failed": "diagnostics.event.progress_failed",
  "progress.recovered": "diagnostics.event.progress_recovered",
  "progress.stopped": "diagnostics.event.progress_stopped",
  "progress.stop_failed": "diagnostics.event.progress_stop_failed",
};

const EVENT_CODES = Object.keys(EVENT_LABEL_KEYS);

function eventBaseLabel(code: string): string {
  const key = EVENT_LABEL_KEYS[code];
  return key ? t(key) : t("diagnostics.unknownEvent");
}

function eventLabel(
  event: { code: string; http?: number; ms?: number; count?: number },
  fallback = "",
): string {
  const key = EVENT_LABEL_KEYS[event.code];
  if (!key) return fallback || t("diagnostics.unknownEvent");
  let label = t(key);
  if (event.http != null) label += ` · HTTP ${event.http}`;
  if (event.ms != null) label += ` · ${event.ms} ms`;
  if ((event.count ?? 0) > 1) {
    label += event.code === "progress.recovered"
      ? ` · ${t("diagnostics.eventRecoveredSuffix", { count: event.count ?? 0 })}`
      : ` × ${event.count}`;
  }
  return label;
}

function matchingEventCodes(query: string): string {
  const needle = query.toLowerCase();
  if (!needle) return "";
  const matches = EVENT_CODES.filter(
    (code) => code.toLowerCase().includes(needle) || eventBaseLabel(code).toLowerCase().includes(needle),
  );
  return matches.length ? `,${matches.join(",")},` : "";
}

function buildReport(rows: Entry[], more: boolean): string {
  let report = `${t("diagnostics.reportTitle")}\n`;
  if (more) report += `${t("diagnostics.reportTruncated")}\n`;
  for (const row of [...rows].reverse()) {
    const event = row.event;
    let fields = "";
    for (const key of ["position", "confirmed", "sinceAckMs", "request"] as const) {
      const value = event[key];
      if (typeof value === "number") fields += `  ${key}=${value}`;
    }
    report += `+${row.elapsed} ms  ${row.module}  ${event.code}  ${eventLabel(event, row.label)}${fields}\n`;
  }
  return report;
}

const pad = (value: number) => String(value).padStart(2, "0");

function clock(at: number, date = false) {
  const d = new Date(at);
  const prefix = date ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ` : "";
  return prefix + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function explanation(row: Entry) {
  const e = row.event;
  if (e.code === "progress.stop_failed") {
    return e.confirmed == null
      ? t("diagnostics.explainStopNoConfirm")
      : t("diagnostics.explainStopConfirmed", {
          confirmed: formatPlaybackClock(e.confirmed),
          position: formatPlaybackClock(e.position ?? 0),
        });
  }
  if (e.code === "playback.fallback") return t("diagnostics.explainFallback");
  if (e.code === "progress.failed") return t("diagnostics.explainProgressFailed");
  if (e.code === "mpv.started") return t("diagnostics.explainMpvStarted");
  if (e.code === "library.failed") return t("diagnostics.explainLibraryFailed");
  if (e.code === "app.unfinished") return t("diagnostics.explainUnfinished");
  if (e.code === "app.gap") return t("diagnostics.explainGap");
  return "";
}

function levelColor(level: string): string {
  const palette = uiLayout.diagnosticsLevelColor;
  if (level === "error") return palette.error;
  if (level === "warn") return palette.warn;
  if (level === "recovered") return palette.recovered;
  return palette.info;
}

function levelGlyph(level: string): string {
  if (level === "error") return "⊗";
  if (level === "warn") return "△";
  if (level === "recovered") return "✓";
  return "●";
}

export function DiagnosticsPanel() {
  const entries = signal<Entry[]>([]);
  const expandedId = signal<number>(0);
  const onlyIssues = signal<boolean>(false);
  const search = signal<string>("");
  const error = signal<string>("");
  const health = signal<string>("");
  const memoryOnly = signal<boolean>(false);
  const verbose = signal<number>(0);
  const more = signal<boolean>(false);
  const preview = signal<string>("");
  const includeVersion = signal<boolean>(true);
  const saving = signal<boolean>(false);

  const countText = computed(() =>
    t("diagnostics.recordCount", { count: entries().length + (more() ? "+" : "") }),
  );

  let generation = 0;
  let busy = false;
  let closed = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let revision = "";
  let snapshot = "";

  async function query(filter: object) {
    const data = JSON.parse(await Diagnostics.query(JSON.stringify(filter)));
    if (data.error) throw new Error(data.error);
    return data;
  }

  async function refresh(older = false) {
    if (busy || closed || preview()) return;
    const ticket = generation;
    busy = true;
    try {
      const needle = search().trim();
      const data = await query({
        sid: "",
        level: onlyIssues() ? "issues" : "",
        search: needle,
        codes: needle ? matchingEventCodes(needle) : "",
        module: "",
        since: 0,
        before: older ? entries().at(-1)?.id : 0,
        revision: older ? "" : revision,
      });
      if (closed || ticket !== generation) return;
      error.set("");
      memoryOnly.set(Boolean(data.memory));
      health.set(
        data.memory
          ? t("diagnostics.storageMemory", { lost: data.lost })
          : t("diagnostics.storageLocal"),
      );
      verbose.set(data.verbose ?? 0);
      if (data.unchanged) return;
      if (!older) revision = data.revision ?? "";
      const page: Entry[] = data.rows ?? [];
      more.set(Boolean(data.more));
      entries.set(older ? [...entries(), ...page] : page);
    } catch {
      if (ticket === generation && !closed) error.set(t("diagnostics.loadFailed"));
    } finally {
      busy = false;
      if (!closed && ticket !== generation && !debounce) void refresh();
    }
  }

  function reset(delay = 0) {
    generation++;
    revision = "";
    error.set("");
    more.set(false);
    clearTimeout(debounce);
    debounce = undefined;
    if (delay) {
      debounce = setTimeout(() => {
        debounce = undefined;
        void refresh();
      }, delay);
    } else {
      void refresh();
    }
  }

  function showPreview(withVersion: boolean) {
    includeVersion.set(withVersion);
    preview.set((withVersion ? `Nexus ${appInfo().version ?? t("diagnostics.devBuild")} · ${platformName}\n` : "") + snapshot);
  }

  async function prepareExport() {
    const ticket = generation;
    try {
      const targetSid = entries()[0]?.sid ?? "";
      const data = await query({ sid: targetSid, export: true });
      if (closed || ticket !== generation) return;
      const exportRows = ((data.rows ?? []) as Entry[]).length ? (data.rows as Entry[]) : entries();
      snapshot = buildReport(exportRows, Boolean(data.more));
      showPreview(true);
    } catch {
      toast(t("diagnostics.previewFailed"));
    }
  }

  async function copyRecentSummary() {
    try {
      const targetSid = entries()[0]?.sid ?? "";
      const data = await query({ sid: targetSid, export: true });
      const exportRows = ((data.rows ?? []) as Entry[]).length ? (data.rows as Entry[]) : entries();
      const text = buildReport(exportRows.slice(0, 60), Boolean(data.more));
      const status = await Clipboard.writeText(text);
      toast(status === "failed" ? t("diagnostics.clipboardFailed") : t("diagnostics.copiedSummary"));
    } catch {
      toast(t("diagnostics.clipboardFailed"));
    }
  }

  async function copyRowSummary(row: Entry) {
    try {
      const text = [
        clock(row.at, true),
        row.sid,
        row.event.code,
        eventLabel(row.event, row.label),
        explanation(row),
      ]
        .filter(Boolean)
        .join("  ");
      const status = await Clipboard.writeText(text);
      toast(status === "failed" ? t("diagnostics.clipboardFailed") : t("diagnostics.copiedSummary"));
    } catch {
      toast(t("diagnostics.clipboardFailed"));
    }
  }

  async function saveReport() {
    const report = preview();
    if (saving() || !report) return;
    saving.set(true);
    try {
      const path = await FileDialog.saveFile({
        title: t("diagnostics.saveDialogTitle"),
        fileName: "Nexus-diagnostics.txt",
      });
      if (path) {
        await writeFile(path, report);
        toast(t("diagnostics.reportSaved"));
      }
    } catch {
      toast(t("diagnostics.saveFailed"));
    } finally {
      saving.set(false);
    }
  }

  void refresh();
  const timer = setInterval(() => {
    if (!debounce && !preview()) void refresh();
  }, 1000);
  cleanup(() => {
    closed = true;
    clearTimeout(debounce);
    clearInterval(timer);
  });

  return (
    <View class="gap-4">
      {preview() ? (
        <View class="gap-4">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-2">
              <Button
                style={transition()}
                label={t("common.back")}
                icon="chevron-left"
                variant="outline"
                size="sm"
                onPress={() => {
                  snapshot = "";
                  preview.set("");
                }}
              />
              <Text class="text-foreground font-semibold text-sm">{t("diagnostics.exportPreview")}</Text>
            </View>
            <Button
              style={transition()}
              label={t("diagnostics.saveToDevice")}
              icon="download"
              size="sm"
              disabled={saving()}
              onPress={() => void saveReport()}
            />
          </View>

          <View class="flex-row items-center gap-2">
            <Switch checked={includeVersion()} onCheckedChange={(e) => showPreview(e.checked)} />
            <Text class="text-foreground text-xs">{t("diagnostics.includeVersion")}</Text>
          </View>
          <Text class="text-muted-foreground text-xs">{t("diagnostics.previewHint")}</Text>
          <Scroll class="rounded-md bg-muted/40 p-4 max-h-80" smoothWheel>
            <Text class="text-foreground text-xs">{preview()}</Text>
          </Scroll>
        </View>
      ) : (
        <View class="gap-4">
          <View class="gap-1">
        <Text class="text-foreground font-semibold text-base">{t("common.diagnostics")}</Text>
        <Text class="text-muted-foreground text-xs">{t("diagnostics.compactHint")}</Text>
      </View>

      <View class="flex-row flex-wrap items-center justify-between gap-2 pb-3 border-b border-border">
        <Text class={memoryOnly() ? "text-destructive text-xs" : "text-muted-foreground text-xs"}>
          {health() || t("diagnostics.storageLocal")}
        </Text>
        <View class="flex-row flex-wrap items-center gap-2">
          <Button
            style={transition()}
            label={
              verbose()
                ? t("diagnostics.verboseModeMinutes", { minutes: Math.ceil(verbose() / 60) })
                : t("diagnostics.verboseMode15")
            }
            variant={verbose() ? "secondary" : "outline"}
            size="sm"
            onPress={() => {
              Diagnostics.setVerbose(!verbose());
              void refresh();
            }}
          />
          <Button
            style={transition()}
            label={t("diagnostics.copyRecentSummary")}
            icon="copy"
            variant="outline"
            size="sm"
            onPress={() => void copyRecentSummary()}
          />
          <Button
            style={transition()}
            label={t("diagnostics.exportReport")}
            icon="download"
            variant="outline"
            size="sm"
            onPress={() => void prepareExport()}
          />
        </View>
      </View>

      <View class="flex-row flex-wrap items-center gap-2">
        <View class="flex-1 min-w-0">
          <Input
            value={search()}
            placeholder={t("diagnostics.searchEventsPlaceholder")}
            onChange={(e) => {
              search.set(e.value);
              reset(200);
            }}
          />
        </View>
        <Button
          style={transition()}
          label={onlyIssues() ? t("diagnostics.showAll") : t("diagnostics.onlyIssues")}
          variant={onlyIssues() ? "secondary" : "outline"}
          size="sm"
          onPress={() => {
            onlyIssues.set(!onlyIssues());
            reset();
          }}
        />
        <Text class="text-muted-foreground text-xs tabular-nums">{countText()}</Text>
      </View>

      {error() ? (
        <View class="flex-row items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
          <Text class="text-destructive text-xs flex-1">{error()}</Text>
          <Button label={t("library.retry")} variant="outline" size="sm" onPress={() => void refresh()} />
        </View>
      ) : null}

      {!entries().length && !error() ? (
        <View class="py-10 items-center gap-2">
          <Text class="text-muted-foreground text-sm">
            {onlyIssues() ? t("diagnostics.noSessionIssues") : t("diagnostics.noMatchingRecords")}
          </Text>
          {onlyIssues() || search().trim() ? (
            <Button
              label={t("diagnostics.resetFilters")}
              variant="outline"
              size="sm"
              onPress={() => {
                onlyIssues.set(false);
                search.set("");
                reset();
              }}
            />
          ) : null}
        </View>
      ) : (
        <View class="gap-0">
          {entries().map((row) => {
            const open = expandedId() === row.id;
            const detailPairs = [
              [t("diagnostics.fieldSource"), moduleLabel(row.module)],
              [t("diagnostics.fieldElapsed"), `+${row.elapsed} ms`],
              [t("diagnostics.fieldResponse"), row.event.http == null ? "" : `HTTP ${row.event.http}`],
              [t("diagnostics.fieldPosition"), row.event.position == null ? "" : formatPlaybackClock(row.event.position)],
              [t("diagnostics.fieldConfirmed"), row.event.confirmed == null ? "" : formatPlaybackClock(row.event.confirmed)],
              [t("diagnostics.fieldSession"), row.sid],
            ].filter((pair) => pair[1]);
            return (
              <View class="border-b border-border/70">
                <View
                  focusable
                  onPress={() => expandedId.set(open ? 0 : row.id)}
                  class={
                    open
                      ? "flex-row items-center gap-2.5 px-2.5 py-2.5 rounded-md bg-secondary/70"
                      : "flex-row items-center gap-2.5 px-2.5 py-2.5 hover:bg-accent/40 rounded-md"
                  }
                >
                  <Text class="text-muted-foreground text-xs tabular-nums shrink-0">{clock(row.at)}</Text>
                  <Text class="text-sm shrink-0" style={{ color: levelColor(row.level) }}>
                    {levelGlyph(row.level)}
                  </Text>
                  <Text class="text-muted-foreground text-xs shrink-0">{moduleLabel(row.module)}</Text>
                  <Text class="text-foreground text-xs flex-1 min-w-0 line-clamp-1">
                    {eventLabel(row.event, row.label)}
                  </Text>
                </View>

                {open ? (
                  <View class="mx-2.5 mb-2.5 mt-1 rounded-md bg-muted/40 p-3 gap-2">
                    {explanation(row) ? (
                      <Text class="text-muted-foreground text-xs">{explanation(row)}</Text>
                    ) : null}
                    <View class="flex-row flex-wrap gap-x-5 gap-y-1">
                      {detailPairs.map((pair) => (
                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-muted-foreground text-xs">{pair[0]}:</Text>
                          <Text class="text-foreground text-xs tabular-nums">{pair[1]}</Text>
                        </View>
                      ))}
                    </View>
                    <View class="flex-row items-center justify-between gap-2 pt-1">
                      <Text class="text-muted-foreground text-xs">{row.event.code}</Text>
                      <Button
                        label={t("diagnostics.copyEventSummary")}
                        variant="outline"
                        size="sm"
                        onPress={() => void copyRowSummary(row)}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
          {more() ? (
            <View class="pt-3 items-center">
              <Button
                label={t("diagnostics.loadOlder")}
                variant="ghost"
                size="sm"
                onPress={() => void refresh(true)}
              />
            </View>
          ) : null}
        </View>
      )}
        </View>
      )}
    </View>
  );
}
