import { contentMotion, transition } from "../../theme/motion";
import { t, type TranslationKey } from "nsh/i18n";
import { appInfo, cleanup, Clipboard, computed, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { writeFile } from "fs/promises";
import { Button, Input, Select, Switch, toast } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
import { platformName } from "../../lib/platform";
import type { Measurements } from "../../lib/diagnostics";
import { formatPlaybackClock } from "../player/store";

interface Session {
  id: number;
  sid: string;
  kind: string;
  at: number;
}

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

interface HostLine {
  time: string;
  label?: string;
  level: string;
  source: string;
  sid: string;
  code?: string;
  http?: number;
}

const tabs = ["diagnostics.tabSession", "diagnostics.tabAllEvents", "diagnostics.tabRuntimeLog"] as const;
const moduleCodes = ["", "app", "auth", "library", "cache", "playback", "mpv", "progress"] as const;
function moduleLabel(code: string) {
  const known = moduleCodes.find(value => value === code);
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

function runtimeLabel(row: HostLine): string {
  if (!row.code) return row.label || t("diagnostics.runtimeRedacted");
  const base = eventBaseLabel(row.code);
  return row.http != null && row.http >= 100 && row.http < 600
    ? `${base} · HTTP ${row.http}`
    : base;
}

function matchingEventCodes(query: string): string {
  const needle = query.toLowerCase();
  if (!needle) return "";
  const matches = EVENT_CODES.filter((code) =>
    code.toLowerCase().includes(needle) || eventBaseLabel(code).toLowerCase().includes(needle));
  return matches.length ? `,${matches.join(",")},` : "";
}

function buildReport(rows: Entry[], more: boolean, sid: string): string {
  let report = `${t("diagnostics.reportTitle")}\n${sid}\n`;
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
const levels = [
  "diagnostics.levelAll",
  "diagnostics.levelIssues",
  "diagnostics.levelError",
  "diagnostics.levelWarn",
  "diagnostics.levelInfo",
  "diagnostics.levelDebug",
] as const;
const levelKeys = ["", "issues", "error", "warn", "info", "debug"];
const ranges = ["diagnostics.range7d", "diagnostics.range24h", "diagnostics.range1h"] as const;
const horizontal = { flexDirection: "row", alignItems: "center", gap: 10 } as const;
const muted = "text-muted-foreground";
const pad = (value: number) => String(value).padStart(2, "0");

function clock(at: number, date = false) {
  const d = new Date(at);
  const prefix = date ? `${pad(d.getMonth() + 1)}/${pad(d.getDate())}  ` : "";
  return prefix + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function explanation(row: Entry) {
  const e = row.event;
  if (e.code === "progress.stop_failed") {
    return e.confirmed == null ? t("diagnostics.explainStopNoConfirm")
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

function Detail(props: { row: Entry; open: () => void; stream: boolean }) {
  const row = () => props.row;
  const e = () => row().event;
  async function copySummary() {
    const event = row();
    try {
      const status = await Clipboard.writeText([clock(event.at, true), event.sid, event.event.code, eventLabel(event.event, event.label), explanation(event)].filter(Boolean).join("  "));
      toast(status === "failed" ? t("diagnostics.clipboardFailed") : t("diagnostics.copiedSummary"));
    } catch {
      toast(t("diagnostics.clipboardFailed"));
    }
  }
  return (
    <View class="rounded-lg bg-card" style={{ padding: 22, gap: 14 }}>
      <View style={{ ...horizontal, justifyContent: "space-between" }}>
        <Text class={muted}>{t("diagnostics.eventDetails")}</Text>
        <Text class={muted}>{clock(row().at)}</Text>
      </View>
      <Text class="text-foreground font-semibold" style={{ fontSize: 18 }}>{eventLabel(row().event, row().label)}</Text>
      {explanation(row()) ? <Text class={muted} style={{ fontSize: 13 }}>{explanation(row())}</Text> : null}
      {[
        [t("diagnostics.fieldSource"), moduleLabel(row().module)],
        [t("diagnostics.fieldElapsed"), "+" + row().elapsed + " ms"],
        [t("diagnostics.fieldResponse"), e().http == null ? "" : "HTTP " + e().http],
        [t("diagnostics.fieldRequest"), e().request == null ? "" : "#" + e().request],
        [t("diagnostics.fieldPosition"), e().position == null ? "" : formatPlaybackClock(e().position!)],
        [t("diagnostics.fieldConfirmed"), e().confirmed == null ? "" : formatPlaybackClock(e().confirmed!)],
        [t("diagnostics.fieldSinceAck"), e().sinceAckMs == null ? "" : e().sinceAckMs + " ms"],
        [t("diagnostics.fieldSession"), row().sid],
      ].filter((pair) => pair[1]).map((pair) => (
        <View class="border-b border-border" style={{ ...horizontal, justifyContent: "space-between", paddingBottom: 10 }}>
          <Text class={muted} style={{ fontSize: 12 }}>{pair[0]}</Text>
          <Text class="text-foreground" style={{ fontSize: 12 }}>{pair[1]}</Text>
        </View>
      ))}
      <Text class={muted} style={{ fontSize: 12 }}>{e().code}</Text>
      <Button label={t("diagnostics.copyEventSummary")} variant="outline" size="sm" onPress={copySummary} />
      {props.stream ? <Button label={t("diagnostics.viewSession")} variant="outline" size="sm" onPress={props.open} /> : null}
    </View>
  );
}

export function DiagnosticsScreen(props: { onBack: () => void }) {
  const tab = signal(0);
  const narrow = signal(false);
  const session = signal("");
  const sessions = signal<Session[]>([]);
  const entries = signal<Entry[]>([]);
  const host = signal<HostLine[]>([]);
  const selected = signal(0);
  const issues = signal(false);
  const following = signal(true);
  const pending = signal(0);
  const search = signal("");
  const source = signal(0);
  const level = signal(0);
  const range = signal(0);
  const error = signal("");
  const runtimeNote = signal("");
  const health = signal("");
  const memoryOnly = signal(false);
  const verbose = signal(0);
  const more = signal(false);
  const preview = signal("");
  const panelMotion = contentMotion(() => preview() ? "preview" : tab());
  const version = signal(true);
  const saving = signal(false);
  const active = computed(() => sessions().find((s) => s.sid === session()));
  const detail = computed(() => entries().find((r) => r.id === selected()));
  const stopFailure = computed(() => entries().find((r) => r.event.code === "progress.stop_failed"));
  const rows = computed(() => tab() === 0 ? entries().slice().reverse() : entries());
  let generation = 0;
  let busy = false;
  let closed = false;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const sessionMore = signal(false);
  let sessionCursor = 0;
  let latest = 0;
  let previous = "";
  let revision = "";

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
      if (tab() === 2) {
        const data = JSON.parse(await Diagnostics.runtimeTail());
        if (closed || ticket !== generation) return;
        const notes: Record<string, string> = {
          host: t("diagnostics.runtimeHostMissing"),
          waiting: t("diagnostics.runtimeWaiting"),
          unavailable: t("diagnostics.runtimeUnavailable"),
          file: t("diagnostics.runtimeFileNote", { skipped: data.skipped }),
        };
        runtimeNote.set(notes[data.state]);
        const needle = search().trim().toLowerCase();
        host.set((data.rows ?? []).filter((r: HostLine) =>
          [runtimeLabel(r), r.source, r.sid, r.level].join(" ").toLowerCase().includes(needle)));
        error.set("");
        return;
      }
      if (tab() === 0 && !sessions().length) {
        const list = await query({ sessions: true, before: sessionCursor });
        if (closed || ticket !== generation) return;
        sessionMore.set(list.rows.length > 100);
        if (session() && !list.rows.some((s: Session) => s.sid === session())) {
          const target = await query({ sessions: true, sid: session() });
          if (closed || ticket !== generation) return;
          list.rows.unshift(...target.rows);
        }
        sessions.set(list.rows.slice(0, 100));
        if (!sessions().some((s) => s.sid === session())) {
          session.set((!sessionCursor && sessions().find((s) => s.kind === "playback")?.sid) || sessions()[0]?.sid || "");
        }
        if (!session()) return;
      }
      const data = await query({
        sid: tab() === 0 ? session() : "",
        level: tab() === 0 ? (issues() ? "issues" : "") : levelKeys[level()],
        search: tab() === 1 ? search().trim() : "",
        codes: tab() === 1 && search().trim() ? matchingEventCodes(search().trim()) : "",
        module: tab() === 1 && source() ? moduleCodes[source()] : "",
        since: tab() === 1 && range() ? Date.now() - (range() === 1 ? 24 : 1) * 3600000 : 0,
        before: older ? entries().at(-1)?.id : 0,
        revision: older || range() ? "" : revision,
      });
      if (closed || ticket !== generation) return;
      error.set("");
      memoryOnly.set(data.memory);
      health.set(data.memory
        ? t("diagnostics.storageMemory", { lost: data.lost })
        : t("diagnostics.storageLocal"));
      verbose.set(data.verbose);
      if (data.unchanged) return;
      const page: Entry[] = data.rows;
      const newest = page[0]?.id ?? 0;
      if (!following() && !older) {
        pending.set(page.filter((r) => r.id > latest).length);
        return;
      }
      const signature = [newest, page.length, page.at(-1)?.id, data.more].join("/");
      if (signature === previous && !older) return;
      if (!older) revision = data.revision ?? "";
      previous = signature;
      if (!older) latest = newest;
      more.set(data.more);
      entries.set(older ? [...entries(), ...page] : page);
      if (!detail()) selected.set(page.find((r) => r.level === "error")?.id ?? page.find((r) => r.level === "warn")?.id ?? newest);
    } catch {
      if (ticket === generation && !closed) error.set(t("diagnostics.loadFailed"));
    } finally {
      busy = false;
      if (!closed && ticket !== generation && !debounce) void refresh();
    }
  }

  function reset(delay = 0) {
    generation++;
    previous = "";
    revision = "";
    error.set("");
    entries.set([]);
    host.set([]);
    more.set(false);
    selected.set(0);
    following.set(true);
    pending.set(0);
    clearTimeout(debounce);
    debounce = undefined;
    if (delay) {
      debounce = setTimeout(() => {
        debounce = undefined;
        void refresh();
      }, delay);
    } else void refresh();
  }

  function switchTab(i: number) {
    tab.set(i);
    search.set("");
    source.set(0);
    level.set(0);
    range.set(0);
    issues.set(false);
    if (i === 0) {
      sessions.set([]);
      session.set("");
      sessionCursor = 0;
    }
    reset();
  }

  let snapshot = "";
  function showPreview(include: boolean) {
    version.set(include);
    preview.set((include ? `Nexus ${appInfo().version ?? t("diagnostics.devBuild")} · ${platformName}\n` : "") + snapshot);
  }

  async function prepare() {
    const sid = session();
    const ticket = generation;
    try {
      const data = await query({ sid, export: true });
      if (closed || session() !== sid || ticket !== generation) return;
      snapshot = buildReport((data.rows ?? []) as Entry[], Boolean(data.more), sid);
      showPreview(true);
    } catch {
      toast(t("diagnostics.previewFailed"));
    }
  }

  async function save() {
    const report = preview();
    if (saving() || !report) return;
    saving.set(true);
    try {
      const path = await FileDialog.saveFile({ title: t("diagnostics.saveDialogTitle"), fileName: "Nexus-diagnostics.txt" });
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

  function openSession(sid: string) {
    sessions.set([]);
    sessionCursor = 0;
    tab.set(0);
    issues.set(false);
    session.set(sid);
    reset();
  }

  function back() {
    generation++;
    if (preview()) { snapshot = ""; preview.set(""); }
    else props.onBack();
  }

  void refresh();
  const timer = setInterval(() => {
    if (!debounce && !preview() && (tab() !== 2 || following())) void refresh();
  }, 500);
  cleanup(() => {
    closed = true;
    clearTimeout(debounce);
    clearInterval(timer);
  });

  return (
    <View class="flex-1 bg-background text-foreground" style={{ flex: 1, width: "100%", maxWidth: 1420, alignSelf: "center", padding: narrow() ? 16 : 32, gap: 18 }}
      onLayout={(e) => narrow.set(e.bounds.size.width < 950)}
      onKeyDown={(e) => {
        if (e.key === "Escape") back();
        if (preview() || tab() === 2 || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
        const index = rows().findIndex((r) => r.id === selected());
        const row = rows()[index + (e.key === "ArrowDown" ? 1 : -1)];
        if (row) selected.set(row.id);
      }}>
      <View style={{ ...horizontal, flexWrap: "wrap" }}>
        <Button label={t("common.back")} variant="outline" size="sm" icon="chevron-left" onPress={back} />
        <Text class="text-foreground font-semibold" style={{ fontSize: 24, flex: 1 }}>
          {preview() ? t("diagnostics.exportPreview") : t("common.diagnostics")}
        </Text>
        {preview() ? <Button label={t("diagnostics.saveToDevice")} size="sm" onPress={save} disabled={saving()} /> :
          tab() === 0 && session() ? <Button label={t("diagnostics.exportSession")} variant="outline" size="sm" icon="download" onPress={() => prepare()} /> : null}
      </View>
      {preview() ? (
        <View style={{ flex: 1, gap: 16, ...panelMotion }}>
          <View style={horizontal}>
            <Switch checked={version()} onCheckedChange={(e) => showPreview(e.checked)} />
            <Text class="text-foreground">{t("diagnostics.includeVersion")}</Text>
          </View>
          <Text class={muted}>{t("diagnostics.previewHint")}</Text>
          <Scroll style={{ flex: 1 }} smoothWheel>
            <View class="bg-card rounded-lg" style={{ padding: 22 }}>
              <Text class="text-foreground" style={{ fontSize: 13 }}>{preview()}</Text>
            </View>
          </Scroll>
        </View>
      ) : (
        <View style={{ flex: 1, gap: 14, ...panelMotion }}>
          <View class="border-b border-border" style={{ ...horizontal, paddingBottom: 12, flexWrap: "wrap" }}>
            {tabs.map((key, i) => (
              <Button style={transition()} label={t(key)} variant={tab() === i ? "secondary" : "ghost"} size="sm" onPress={() => switchTab(i)} />
            ))}
            <View style={{ flex: 1 }} />
            <Text class={memoryOnly() ? "text-destructive" : muted} style={{ fontSize: 12 }}>{health()}</Text>
            <Button label={verbose() ? t("diagnostics.verboseModeMinutes", { minutes: Math.ceil(verbose() / 60) }) : t("diagnostics.verboseMode15")}
              variant={verbose() ? "secondary" : "outline"} size="sm"
              onPress={() => { Diagnostics.setVerbose(!verbose()); void refresh(); }} />
          </View>
          {error() ? <Button label={error()} variant="outline" onPress={() => refresh()} /> : null}
          {tab() === 0 ? (
            <View style={{ ...horizontal, flexWrap: "wrap" }}>
              <View style={{ width: 262 }}>
                {active() ? (
                  <Select accessibilityLabel={t("diagnostics.selectSession")} value={session()}
                    items={sessions().map((s) => ({ value: s.sid, title: t("diagnostics.session", { kind: moduleLabel(s.kind), time: clock(s.at, true) }) }))}
                    onValueChange={(e) => { if (e.value) { session.set(e.value); reset(); } }} />
                ) : <Text class={muted}>{t("diagnostics.noSessions")}</Text>}
              </View>
              <Button label={t("diagnostics.older")} size="sm" variant="ghost" disabled={!active() || sessions().at(-1)?.sid === session() && !sessionMore()}
                onPress={() => {
                  const i = sessions().findIndex((s) => s.sid === session());
                  if (sessions()[i + 1]) session.set(sessions()[i + 1].sid);
                  else { sessionCursor = sessions()[i].id; session.set(""); sessions.set([]); }
                  reset();
                }} />
              <Button label={t("diagnostics.newer")} size="sm" variant="ghost" disabled={session() === sessions()[0]?.sid && !sessionCursor}
                onPress={() => {
                  const i = sessions().findIndex((s) => s.sid === session());
                  if (i > 0) { session.set(sessions()[i - 1].sid); reset(); }
                  else switchTab(0);
                }} />
              <View style={{ flex: 1 }} />
              {stopFailure() ? <Text class="text-destructive" style={{ fontSize: 13 }}>{t("diagnostics.exitUnconfirmed")}</Text> : null}
              <Button label={issues() ? t("diagnostics.showAll") : t("diagnostics.onlyIssues")} variant="outline" size="sm" onPress={() => { issues.set(!issues()); reset(); }} />
            </View>
          ) : (
            <View style={{ ...horizontal, flexWrap: "wrap" }}>
              <View style={{ flex: 1, minWidth: 160 }}>
                <Input value={search()} placeholder={tab() === 2 ? t("diagnostics.searchRuntimePlaceholder") : t("diagnostics.searchEventsPlaceholder")} onChange={(e) => { search.set(e.value); reset(220); }} />
              </View>
              {tab() === 1 ? (
                <View style={horizontal}>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={moduleLabel("")} value={String(source())}
                      items={moduleCodes.map((code, i) => ({ title: moduleLabel(code), value: String(i) }))}
                      onValueChange={(e) => { source.set(Number(e.value)); reset(); }} />
                  </View>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={t(levels[0])} value={String(level())}
                      items={levels.map((key, i) => ({ title: t(key), value: String(i) }))}
                      onValueChange={(e) => { level.set(Number(e.value)); reset(); }} />
                  </View>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={t(ranges[0])} value={String(range())}
                      items={ranges.map((key, i) => ({ title: t(key), value: String(i) }))}
                      onValueChange={(e) => { range.set(Number(e.value)); reset(); }} />
                  </View>
                </View>
              ) : null}
              <Button label={following() ? t("diagnostics.pauseFollow") : t("diagnostics.resumeFollow", { pending: pending() ? " · " + pending() : "" })}
                size="sm" variant="secondary" onPress={() => following() ? following.set(false) : reset()} />
            </View>
          )}
          {tab() === 2 ? (
            <Scroll style={{ flex: 1 }} smoothWheel onScroll={(e) => { if (e.offset.y > 10) following.set(false); }}>
              <Text class={muted}>{runtimeNote()}</Text>
              {host().map((r) => (
                <View class="border-b border-border" style={{ ...horizontal, paddingVertical: 12 }}>
                  <Text class={muted}>{clock(Date.parse(r.time))}</Text>
                  <Text class="text-foreground">{r.level}  ·  {r.source}</Text>
                  <Text class={muted}>{runtimeLabel(r)}  {r.sid}</Text>
                </View>
              ))}
            </Scroll>
          ) : (
            <View style={{ flex: 1, gap: 10 }}>
            <View style={{ ...horizontal, justifyContent: "space-between" }}>
              <Text class={muted} style={{ fontSize: 12 }}>{tab() === 0 ? t("diagnostics.sessionTimeline") : t("diagnostics.latestEvents")}</Text>
              <Text class={muted} style={{ fontSize: 12 }}>{t("diagnostics.recordCount", { count: rows().length + (more() ? "+" : "") })}</Text>
            </View>
            <View style={{ flex: 1, flexDirection: "row", gap: 24 }}>
              <Scroll style={{ flex: 1 }} contentStyle={{ width: "100%" }} smoothWheel
                onScroll={(e) => { if (tab() === 1 && e.offset.y > 10) following.set(false); }}>
                {!rows().length ? (
                  <View style={{ padding: 30, gap: 14, alignItems: "center" }}>
                    <Text class={muted}>{issues() ? t("diagnostics.noSessionIssues") : t("diagnostics.noMatchingRecords")}</Text>
                    <Button label={t("diagnostics.resetFilters")} size="sm" variant="outline" onPress={() => switchTab(tab())} />
                  </View>
                ) : null}
                {rows().map((r) => (
                  <View>
                    <View class={selected() === r.id ? "bg-secondary rounded-md" : "border-b border-border"}
                      focusable onPress={() => selected.set(r.id)}
                      style={{ ...horizontal, paddingHorizontal: 12, paddingVertical: 14 }}>
                      <Text class={muted} style={{ fontSize: 12 }}>{clock(r.at, tab() === 1)}</Text>
                      <Text style={{ width: 20, fontSize: 15, color: r.level === "error" ? "#ef4444" : r.level === "warn" ? "#d99b16" : r.level === "recovered" ? "#10b981" : "#92929e" }}>
                        {r.level === "error" ? "⊗" : r.level === "warn" ? "△" : r.level === "recovered" ? "✓" : "●"}
                      </Text>
                      <Text class={muted} style={{ fontSize: 12 }}>{moduleLabel(r.module)}</Text>
                      <Text class="text-foreground" style={{ flex: 1, fontSize: 14 }}>{eventLabel(r.event, r.label)}</Text>
                      {!narrow() && tab() === 1 ? <Text class={muted} style={{ fontSize: 11 }}>{r.sid}</Text> : null}
                    </View>
                    {narrow() && selected() === r.id ? <Detail row={r} stream={tab() === 1} open={() => openSession(r.sid)} /> : null}
                  </View>
                ))}
                {more() ? <Button label={t("diagnostics.loadOlder")} variant="ghost" onPress={() => { following.set(false); void refresh(true); }} /> : null}
              </Scroll>
              {!narrow() && detail() ? (
                <Scroll style={{ width: 320 }} contentStyle={{ width: "100%" }} smoothWheel>
                  <Detail row={detail()!} stream={tab() === 1} open={() => openSession(detail()!.sid)} />
                </Scroll>
              ) : null}
            </View>
            </View>
          )}
          <Text class={muted} style={{ fontSize: 12 }}>
            {tab() === 2 ? t("diagnostics.runtimeFooter") : t("diagnostics.eventsFooter")}
          </Text>
        </View>
      )}
    </View>
  );
}
