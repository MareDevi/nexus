import { appInfo, cleanup, Clipboard, computed, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { t, type TranslationKey } from "nsh/i18n";
import { writeFile } from "fs/promises";
import { Badge, Button, Input, Select, Switch, toast } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
import type { Measurements } from "../../../lib/diagnostics";
import { platformName } from "../../../lib/platform";
import { uiLayout } from "../../../theme/layout";
import { transition } from "../../../theme/motion";
import { formatPlaybackClock } from "../../player/store";

interface LogEntry {
  id: number;
  at: number;
  sid: string;
  module: string;
  level: string;
  code: string;
  label: string;
  message: string;
  error?: string | null;
  location?: string | null;
  stack?: string | null;
  context?: Record<string, unknown> | null;
  elapsed: number;
  event: Measurements & { code?: string };
}

interface LevelCounts {
  total: number;
  error: number;
  warn: number;
  info: number;
  debug: number;
  recovered: number;
}

const MODULE_CODES = [
  "",
  "app",
  "auth",
  "http",
  "library",
  "cache",
  "playback",
  "mpv",
  "progress",
  "trackers",
  "shaders",
  "rife",
  "danmaku",
  "js",
] as const;

function moduleLabel(code: string): string {
  const known = MODULE_CODES.find((v) => v === code);
  return known ? t(`diagnostics.${known}` as TranslationKey) : t("diagnostics.all");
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

const pad = (v: number) => String(v).padStart(2, "0");

function formatClock(at: number, withDate = false): string {
  const d = new Date(at);
  const prefix = withDate ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ` : "";
  return `${prefix}${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function displayMessage(row: LogEntry): string {
  if (row.message && row.message !== row.code) return row.message;
  const key = EVENT_LABEL_KEYS[row.code];
  let base = key ? t(key) : row.message || row.label || row.code || t("diagnostics.unknownEvent");
  if (row.event?.http != null) base += ` · HTTP ${row.event.http}`;
  if (row.event?.ms != null) base += ` · ${row.event.ms} ms`;
  return base;
}

function levelBadgeText(level: string): string {
  if (level === "error") return "ERROR";
  if (level === "warn") return "WARN";
  if (level === "recovered") return "OK";
  if (level === "debug") return "DEBUG";
  return "INFO";
}

function levelColor(level: string): string {
  const p = uiLayout.diagnosticsLevelColor;
  if (level === "error") return p.error;
  if (level === "warn") return p.warn;
  if (level === "recovered") return p.recovered;
  return p.info;
}

function formatFullErrorMarkdown(row: LogEntry): string {
  const lines = [
    `[${levelBadgeText(row.level)}] [${row.module}] ${displayMessage(row)}`,
    `time: ${formatClock(row.at, true)} (+${row.elapsed} ms)`,
    row.code ? `code: ${row.code}` : "",
    row.location ? `location: ${row.location}` : "",
    row.error ? `cause: ${row.error}` : "",
    row.context ? `context: ${JSON.stringify(row.context, null, 2)}` : "",
    row.stack ? `stack:\n${row.stack}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

function buildExportReport(rows: LogEntry[], more: boolean): string {
  let report = `${t("diagnostics.reportTitle")}\n`;
  if (more) report += `${t("diagnostics.reportTruncated")}\n`;
  for (const row of [...rows].reverse()) {
    const loc = row.location ? `  @${row.location}` : "";
    const err = row.error && row.error !== row.message ? `  cause=${row.error}` : "";
    report += `${formatClock(row.at, true)}  ${levelBadgeText(row.level).padEnd(5)}  [${row.module}]  ${displayMessage(row)}${loc}${err}\n`;
  }
  return report;
}

export function DiagnosticsSection() {
  const entries = signal<LogEntry[]>([]);
  const counts = signal<LevelCounts>({ total: 0, error: 0, warn: 0, info: 0, debug: 0, recovered: 0 });
  const selectedId = signal<number>(0);
  const levelFilter = signal<"" | "error" | "warn">("");
  const moduleFilter = signal<string>("");
  const search = signal<string>("");
  const loadError = signal<string>("");
  const devMode = signal<boolean>(false);
  const more = signal<boolean>(false);
  const narrow = signal<boolean>(false);
  const preview = signal<string>("");
  const includeVersion = signal<boolean>(true);
  const saving = signal<boolean>(false);

  const selectedEntry = computed(() => entries().find((r) => r.id === selectedId()) ?? null);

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
        level: levelFilter(),
        module: moduleFilter(),
        search: needle,
        before: older ? entries().at(-1)?.id ?? 0 : 0,
        revision: older ? "" : revision,
      });
      if (closed || ticket !== generation) return;
      loadError.set("");
      devMode.set(Boolean(data.dev));
      if (data.unchanged) return;
      if (!older) revision = data.revision ?? "";
      const page: LogEntry[] = data.rows ?? [];
      more.set(Boolean(data.more));
      if (data.counts) counts.set(data.counts as LevelCounts);
      const nextEntries = older ? [...entries(), ...page] : page;
      entries.set(nextEntries);
      if (!selectedId() || !nextEntries.some((r) => r.id === selectedId())) {
        const autoPick =
          nextEntries.find((r) => r.level === "error")?.id ??
          nextEntries.find((r) => r.level === "warn")?.id ??
          nextEntries[0]?.id ??
          0;
        selectedId.set(autoPick);
      }
    } catch {
      if (ticket === generation && !closed) loadError.set(t("diagnostics.loadFailed"));
    } finally {
      busy = false;
      if (!closed && ticket !== generation && !debounce) void refresh();
    }
  }

  function reset(delay = 0) {
    generation++;
    revision = "";
    loadError.set("");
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
    const header = withVersion
      ? `Nexus ${appInfo().version ?? t("diagnostics.devBuild")} · ${platformName}\n`
      : "";
    preview.set(header + snapshot);
  }

  async function prepareExport() {
    const ticket = generation;
    try {
      const data = await query({ export: true });
      if (closed || ticket !== generation) return;
      const exportRows = ((data.rows ?? []) as LogEntry[]).length ? (data.rows as LogEntry[]) : entries();
      snapshot = buildExportReport(exportRows, Boolean(data.more));
      showPreview(true);
    } catch {
      toast(t("diagnostics.previewFailed"));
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

  async function handleClearLogs() {
    try {
      await Diagnostics.clear();
      entries.set([]);
      selectedId.set(0);
      counts.set({ total: 0, error: 0, warn: 0, info: 0, debug: 0, recovered: 0 });
      toast(t("diagnostics.clearedLogs"));
      reset();
    } catch {
      toast(t("diagnostics.loadFailed"));
    }
  }

  async function copyFullError(row: LogEntry) {
    try {
      const status = await Clipboard.writeText(formatFullErrorMarkdown(row));
      toast(status === "failed" ? t("diagnostics.clipboardFailed") : t("diagnostics.copiedFullError"));
    } catch {
      toast(t("diagnostics.clipboardFailed"));
    }
  }

  function renderInspector(row: LogEntry) {
    const isErr = row.level === "error";
    const isWarn = row.level === "warn";
    const contextText = row.context ? JSON.stringify(row.context, null, 2) : "";
    const metaRows = [
      [t("diagnostics.fieldLocation"), row.location ?? ""],
      [t("diagnostics.fieldSource"), `${moduleLabel(row.module)} · ${row.sid}`],
      [t("diagnostics.fieldElapsed"), `${formatClock(row.at, true)} (+${row.elapsed} ms)`],
      [t("diagnostics.fieldResponse"), row.event?.http != null ? `HTTP ${row.event.http}` : ""],
      [t("diagnostics.fieldPosition"), row.event?.position != null ? formatPlaybackClock(row.event.position) : ""],
    ].filter((pair) => pair[1]);

    return (
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="flex-row items-center gap-2">
            <Badge
              class="rounded-sm"
              label={levelBadgeText(row.level)}
              variant={isErr ? "destructive" : "secondary"}
            />
            {row.code ? <Text class="text-muted-foreground text-xs">{row.code}</Text> : null}
          </View>
          <Button
            label={t("diagnostics.copyFullError")}
            icon="copy"
            size="sm"
            variant="default"
            onPress={() => void copyFullError(row)}
          />
        </View>

        <View
          class={
            isErr
              ? "rounded-md border border-destructive/40 bg-destructive/10 p-3 gap-1.5"
              : isWarn
                ? "rounded-md border border-border bg-muted/50 p-3 gap-1.5"
                : "rounded-md border border-border bg-muted/30 p-3 gap-1.5"
          }
        >
          <Text class={isErr ? "text-destructive font-semibold text-sm" : "text-foreground font-semibold text-sm"}>
            {displayMessage(row)}
          </Text>
          {row.error && row.error !== row.message ? (
            <Text class="text-foreground text-xs">{row.error}</Text>
          ) : null}
        </View>

        <View class="gap-2">
          {metaRows.map((pair) => (
            <View class="flex-row items-start justify-between gap-3 py-1 border-b border-border/50">
              <Text class="text-muted-foreground text-xs shrink-0">{pair[0]}</Text>
              <Text class="text-foreground text-xs text-right flex-1 min-w-0 tabular-nums">{pair[1]}</Text>
            </View>
          ))}
        </View>

        {contextText ? (
          <View class="gap-1.5">
            <Text class="text-muted-foreground font-semibold text-xs">{t("diagnostics.fieldContext")}</Text>
            <View class="rounded-md border border-border bg-card p-3">
              <Text class="text-foreground text-xs">{contextText}</Text>
            </View>
          </View>
        ) : null}

        {row.stack ? (
          <View class="gap-1.5">
            <Text class="text-muted-foreground font-semibold text-xs">{t("diagnostics.fieldStack")}</Text>
            <View class="rounded-md border border-border bg-card p-3">
              <Text class="text-muted-foreground text-xs">{row.stack}</Text>
            </View>
          </View>
        ) : null}
      </View>
    );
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
    <View
      class="flex-1 flex-col min-h-0"
      onLayout={(e) => narrow.set(e.bounds.size.width < uiLayout.settingsPage.narrowBreakpoint)}
    >
      {preview() ? (
        <View class="flex-1 p-6 gap-4 flex-col min-h-0">
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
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
          <Scroll class="flex-1 rounded-md border border-border bg-card p-4" smoothWheel>
            <Text class="text-foreground text-xs">{preview()}</Text>
          </Scroll>
        </View>
      ) : (
        <View class="flex-1 flex-col min-h-0">
      {/* Compact filter toolbar */}
      <View class="px-5 py-3 border-b border-border/70 flex-row items-center gap-2.5 flex-wrap shrink-0">
        <View class="flex-row items-center gap-1.5">
          <Button
            label={t("diagnostics.allCount", { count: counts().total })}
            size="sm"
            variant={levelFilter() === "" ? "secondary" : "ghost"}
            onPress={() => {
              levelFilter.set("");
              reset();
            }}
          />
          <Button
            label={t("diagnostics.errorCount", { count: counts().error })}
            size="sm"
            variant={levelFilter() === "error" ? "destructive" : "ghost"}
            onPress={() => {
              levelFilter.set("error");
              reset();
            }}
          />
          <Button
            label={t("diagnostics.warnCount", { count: counts().warn })}
            size="sm"
            variant={levelFilter() === "warn" ? "secondary" : "ghost"}
            onPress={() => {
              levelFilter.set("warn");
              reset();
            }}
          />
        </View>

        <View class="w-32 shrink-0">
          <Select
            accessibilityLabel={t("diagnostics.all")}
            value={moduleFilter()}
            items={MODULE_CODES.map((code) => ({ value: code, title: moduleLabel(code) }))}
            onValueChange={(e) => {
              moduleFilter.set(e.value ?? "");
              reset();
            }}
          />
        </View>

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

        {devMode() ? <Badge class="rounded-sm" label={t("diagnostics.devFullMode")} variant="secondary" /> : null}

        <Button
          label={t("diagnostics.clearLogs")}
          icon="trash-2"
          size="sm"
          variant="outline"
          onPress={() => void handleClearLogs()}
        />
        <Button
          label={t("diagnostics.exportReport")}
          icon="download"
          size="sm"
          variant="outline"
          onPress={() => void prepareExport()}
        />
      </View>

      {loadError() ? (
        <View class="mx-5 mt-3 flex-row items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
          <Text class="text-destructive text-xs flex-1">{loadError()}</Text>
          <Button label={t("library.retry")} variant="outline" size="sm" onPress={() => void refresh()} />
        </View>
      ) : null}

      {/* Master-Detail split (A · 左日志流 + 右详情检视器) */}
      <View class="flex-1 flex-row min-h-0">
        <Scroll class="flex-1 min-w-0 border-r border-border/60" contentStyle={{ width: "100%" }} smoothWheel>
          {entries().length === 0 ? (
            <View class="py-16 items-center gap-2">
              <Text class="text-muted-foreground text-sm">{t("diagnostics.noMatchingRecords")}</Text>
              {levelFilter() || moduleFilter() || search().trim() ? (
                <Button
                  label={t("diagnostics.resetFilters")}
                  size="sm"
                  variant="outline"
                  onPress={() => {
                    levelFilter.set("");
                    moduleFilter.set("");
                    search.set("");
                    reset();
                  }}
                />
              ) : null}
            </View>
          ) : (
            <View class="gap-0">
              {entries().map((row) => {
                const selected = selectedId() === row.id;
                return (
                  <View class="border-b border-border/50">
                    <View
                      focusable
                      onPress={() => selectedId.set(row.id)}
                      class={
                        selected
                          ? "px-4 py-2.5 gap-1 bg-secondary/75"
                          : "px-4 py-2.5 gap-1 hover:bg-accent/40"
                      }
                    >
                      <View class="flex-row items-center gap-2">
                        <Text class="text-xs font-semibold shrink-0" style={{ color: levelColor(row.level) }}>
                          {levelBadgeText(row.level)}
                        </Text>
                        <Badge class="rounded-sm" label={row.module} variant="outline" />
                        <Text class="text-muted-foreground text-xs tabular-nums shrink-0">
                          {formatClock(row.at)}
                        </Text>
                        <View class="flex-1" />
                        {row.location ? (
                          <Text class="text-muted-foreground text-xs line-clamp-1">{row.location}</Text>
                        ) : null}
                      </View>
                      <Text class="text-foreground text-xs line-clamp-1">{displayMessage(row)}</Text>
                    </View>

                    {narrow() && selected ? (
                      <View class="px-4 pb-4 pt-2 bg-muted/25">{renderInspector(row)}</View>
                    ) : null}
                  </View>
                );
              })}

              {more() ? (
                <View class="py-3 items-center">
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
        </Scroll>

        {!narrow() ? (
          <Scroll
            class="shrink-0 bg-muted/15"
            style={{ width: uiLayout.settingsPage.inspectorWidth }}
            contentStyle={{ width: "100%" }}
            smoothWheel
          >
            <View class="p-4">
              {selectedEntry() ? (
                renderInspector(selectedEntry()!)
              ) : (
                <View class="py-12 items-center">
                  <Text class="text-muted-foreground text-xs">{t("diagnostics.selectToInspect")}</Text>
                </View>
              )}
            </View>
          </Scroll>
        ) : null}
      </View>
        </View>
      )}
    </View>
  );
}
