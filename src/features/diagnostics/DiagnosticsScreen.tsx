import { contentMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { appInfo, cleanup, Clipboard, computed, Scroll, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { writeFile } from "fs/promises";
import { Button, Input, Select, Switch, toast } from "nsh-shadcn";
import { Diagnostics } from "nexus-native";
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
  label: string;
  level: string;
  source: string;
  sid: string;
}

const tabs = ["按会话", "全部事件", "运行日志"];
const moduleCodes = ["", "app", "auth", "library", "cache", "playback", "mpv", "progress"] as const;
function moduleLabel(code: string) {
  const known = moduleCodes.find(value => value === code);
  return known ? t(`diagnostics.${known}`) : t("diagnostics.all");
}
const levels = ["全部级别", "异常与恢复", "错误", "警告", "信息", "调试"];
const levelKeys = ["", "issues", "error", "warn", "info", "debug"];
const ranges = ["近 7 天", "近 24 小时", "近 1 小时"];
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
    return e.confirmed == null ? "未收到保存确认，下次续播位置可能偏早。"
      : `最后确认 ${formatPlaybackClock(e.confirmed)}，退出位置 ${formatPlaybackClock(e.position ?? 0)}。下次续播位置可能有偏差。`;
  }
  if (e.code === "playback.fallback") return "已尝试使用直连地址。查看后续播放器事件，确认是否开始播放。";
  if (e.code === "progress.failed") return "服务器没有确认这次进度。请查看后续恢复或退出记录。";
  if (e.code === "mpv.started") return "播放器已加载文件，播放位置开始向前移动。";
  if (e.code === "library.failed") return "刷新没有完成。请检查服务器连接，已有的本机快照仍可查看。";
  if (e.code === "app.unfinished") return "上次运行缺少退出记录，原因未知。";
  if (e.code === "app.gap") return "此时间段的记录可能不完整。";
  return "";
}

function Detail(props: { row: Entry; open: () => void; stream: boolean }) {
  const row = () => props.row;
  const e = () => row().event;
  async function copySummary() {
    const event = row();
    try {
      const status = await Clipboard.writeText([clock(event.at, true), event.sid, event.event.code, event.label, explanation(event)].filter(Boolean).join("  "));
      toast(status === "failed" ? "暂时无法写入剪贴板" : "已复制脱敏摘要");
    } catch {
      toast("暂时无法写入剪贴板");
    }
  }
  return (
    <View class="rounded-lg bg-card" style={{ padding: 22, gap: 14 }}>
      <View style={{ ...horizontal, justifyContent: "space-between" }}>
        <Text class={muted}>事件详情</Text>
        <Text class={muted}>{clock(row().at)}</Text>
      </View>
      <Text class="text-foreground font-semibold" style={{ fontSize: 18 }}>{row().label}</Text>
      {explanation(row()) ? <Text class={muted} style={{ fontSize: 13 }}>{explanation(row())}</Text> : null}
      {[
        ["来源", moduleLabel(row().module)],
        ["运行时间", "+" + row().elapsed + " ms"],
        ["响应", e().http == null ? "" : "HTTP " + e().http],
        ["请求序号", e().request == null ? "" : "#" + e().request],
        ["播放位置", e().position == null ? "" : formatPlaybackClock(e().position!)],
        ["最后确认", e().confirmed == null ? "" : formatPlaybackClock(e().confirmed!)],
        ["距确认", e().sinceAckMs == null ? "" : e().sinceAckMs + " ms"],
        ["会话编号", row().sid],
      ].filter((pair) => pair[1]).map((pair) => (
        <View class="border-b border-border" style={{ ...horizontal, justifyContent: "space-between", paddingBottom: 10 }}>
          <Text class={muted} style={{ fontSize: 12 }}>{pair[0]}</Text>
          <Text class="text-foreground" style={{ fontSize: 12 }}>{pair[1]}</Text>
        </View>
      ))}
      <Text class={muted} style={{ fontSize: 12 }}>{e().code}</Text>
      <Button label="复制事件摘要" variant="outline" size="sm" onPress={copySummary} />
      {props.stream ? <Button label="查看所在会话" variant="outline" size="sm" onPress={props.open} /> : null}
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
          host: "开发宿主没有提供日志文件，请在启动 Nexus 的终端查看 NSH 输出。",
          waiting: "等待 NSH 写入运行日志",
          unavailable: "暂时无法读取运行日志",
          file: `只读最近 128 KiB · 已跳过 ${data.skipped} 行 · 非模板原文已隐藏`,
        };
        runtimeNote.set(notes[data.state]);
        const needle = search().trim().toLowerCase();
        host.set((data.rows ?? []).filter((r: HostLine) =>
          [r.label, r.source, r.sid, r.level].join(" ").toLowerCase().includes(needle)));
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
        module: tab() === 1 && source() ? moduleCodes[source()] : "",
        since: tab() === 1 && range() ? Date.now() - (range() === 1 ? 24 : 1) * 3600000 : 0,
        before: older ? entries().at(-1)?.id : 0,
        revision: older || range() ? "" : revision,
      });
      if (closed || ticket !== generation) return;
      error.set("");
      memoryOnly.set(data.memory);
      health.set(data.memory ? `磁盘不可写 · 仅保留内存记录 · 已丢失 ${data.lost} 条` : "仅保存在本机  ·  最长 7 天");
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
      if (ticket === generation && !closed) error.set("暂时无法读取记录，请重试");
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
    preview.set((include ? `Nexus ${appInfo().version ?? "开发版"} · Linux\n` : "") + snapshot);
  }

  async function prepare() {
    const sid = session();
    const ticket = generation;
    try {
      const data = await query({ sid, export: true });
      if (closed || session() !== sid || ticket !== generation) return;
      snapshot = data.report;
      showPreview(true);
    } catch {
      toast("无法生成诊断预览");
    }
  }

  async function save() {
    const report = preview();
    if (saving() || !report) return;
    saving.set(true);
    try {
      const path = await FileDialog.saveFile({ title: "保存诊断记录", fileName: "Nexus-diagnostics.txt" });
      if (path) {
        await writeFile(path, report);
        toast("诊断记录已保存");
      }
    } catch {
      toast("保存失败，请选择可写入的位置");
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
        <Button label="返回" variant="outline" size="sm" icon="chevron-left" onPress={back} />
        <Text class="text-foreground font-semibold" style={{ fontSize: 24, flex: 1 }}>
          {preview() ? "导出预览" : "日志与诊断"}
        </Text>
        {preview() ? <Button label="保存到本机" size="sm" onPress={save} disabled={saving()} /> :
          tab() === 0 && session() ? <Button label="导出本次记录" variant="outline" size="sm" icon="download" onPress={() => prepare()} /> : null}
      </View>
      {preview() ? (
        <View style={{ flex: 1, gap: 16, ...panelMotion }}>
          <View style={horizontal}>
            <Switch checked={version()} onCheckedChange={(e) => showPreview(e.checked)} />
            <Text class="text-foreground">附带应用版本与系统类型</Text>
          </View>
          <Text class={muted}>仅含所选会话的脱敏摘要，最多 1000 条。保存后由你决定是否分享。</Text>
          <Scroll style={{ flex: 1 }} smoothWheel>
            <View class="bg-card rounded-lg" style={{ padding: 22 }}>
              <Text class="text-foreground" style={{ fontSize: 13 }}>{preview()}</Text>
            </View>
          </Scroll>
        </View>
      ) : (
        <View style={{ flex: 1, gap: 14, ...panelMotion }}>
          <View class="border-b border-border" style={{ ...horizontal, paddingBottom: 12, flexWrap: "wrap" }}>
            {tabs.map((title, i) => (
              <Button style={transition()} label={title} variant={tab() === i ? "secondary" : "ghost"} size="sm" onPress={() => switchTab(i)} />
            ))}
            <View style={{ flex: 1 }} />
            <Text class={memoryOnly() ? "text-destructive" : muted} style={{ fontSize: 12 }}>{health()}</Text>
            <Button label={verbose() ? `详细模式 · ${Math.ceil(verbose() / 60)} 分钟` : "详细模式 15 分钟"}
              variant={verbose() ? "secondary" : "outline"} size="sm"
              onPress={() => { Diagnostics.setVerbose(!verbose()); void refresh(); }} />
          </View>
          {error() ? <Button label={error()} variant="outline" onPress={() => refresh()} /> : null}
          {tab() === 0 ? (
            <View style={{ ...horizontal, flexWrap: "wrap" }}>
              <View style={{ width: 262 }}>
                {active() ? (
                  <Select accessibilityLabel="选择会话" value={session()}
                    items={sessions().map((s) => ({ value: s.sid, title: t("diagnostics.session", { kind: moduleLabel(s.kind), time: clock(s.at, true) }) }))}
                    onValueChange={(e) => { if (e.value) { session.set(e.value); reset(); } }} />
                ) : <Text class={muted}>暂无会话</Text>}
              </View>
              <Button label="较早" size="sm" variant="ghost" disabled={!active() || sessions().at(-1)?.sid === session() && !sessionMore()}
                onPress={() => {
                  const i = sessions().findIndex((s) => s.sid === session());
                  if (sessions()[i + 1]) session.set(sessions()[i + 1].sid);
                  else { sessionCursor = sessions()[i].id; session.set(""); sessions.set([]); }
                  reset();
                }} />
              <Button label="较新" size="sm" variant="ghost" disabled={session() === sessions()[0]?.sid && !sessionCursor}
                onPress={() => {
                  const i = sessions().findIndex((s) => s.sid === session());
                  if (i > 0) { session.set(sessions()[i - 1].sid); reset(); }
                  else switchTab(0);
                }} />
              <View style={{ flex: 1 }} />
              {stopFailure() ? <Text class="text-destructive" style={{ fontSize: 13 }}>退出进度未确认</Text> : null}
              <Button label={issues() ? "显示全部" : "仅看异常"} variant="outline" size="sm" onPress={() => { issues.set(!issues()); reset(); }} />
            </View>
          ) : (
            <View style={{ ...horizontal, flexWrap: "wrap" }}>
              <View style={{ flex: 1, minWidth: 160 }}>
                <Input value={search()} placeholder={tab() === 2 ? "搜索来源、级别或会话编号" : "搜索摘要、状态码或会话编号"} onChange={(e) => { search.set(e.value); reset(220); }} />
              </View>
              {tab() === 1 ? (
                <View style={horizontal}>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={moduleLabel("")} value={String(source())}
                      items={moduleCodes.map((code, i) => ({ title: moduleLabel(code), value: String(i) }))}
                      onValueChange={(e) => { source.set(Number(e.value)); reset(); }} />
                  </View>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={levels[0]} value={String(level())}
                      items={levels.map((title, i) => ({ title, value: String(i) }))}
                      onValueChange={(e) => { level.set(Number(e.value)); reset(); }} />
                  </View>
                  <View style={{ width: 120 }}>
                    <Select accessibilityLabel={ranges[0]} value={String(range())}
                      items={ranges.map((title, i) => ({ title, value: String(i) }))}
                      onValueChange={(e) => { range.set(Number(e.value)); reset(); }} />
                  </View>
                </View>
              ) : null}
              <Button label={following() ? "暂停跟随" : `继续跟随${pending() ? " · " + pending() : ""}`}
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
                  <Text class={muted}>{r.label}  {r.sid}</Text>
                </View>
              ))}
            </Scroll>
          ) : (
            <View style={{ flex: 1, gap: 10 }}>
            <View style={{ ...horizontal, justifyContent: "space-between" }}>
              <Text class={muted} style={{ fontSize: 12 }}>{tab() === 0 ? "会话时间线" : "最新事件"}</Text>
              <Text class={muted} style={{ fontSize: 12 }}>{rows().length + (more() ? "+" : "") + " 条记录"}</Text>
            </View>
            <View style={{ flex: 1, flexDirection: "row", gap: 24 }}>
              <Scroll style={{ flex: 1 }} contentStyle={{ width: "100%" }} smoothWheel
                onScroll={(e) => { if (tab() === 1 && e.offset.y > 10) following.set(false); }}>
                {!rows().length ? (
                  <View style={{ padding: 30, gap: 14, alignItems: "center" }}>
                    <Text class={muted}>{issues() ? "本次会话暂无异常" : "暂无匹配记录"}</Text>
                    <Button label="重置筛选" size="sm" variant="outline" onPress={() => switchTab(tab())} />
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
                      <Text class="text-foreground" style={{ flex: 1, fontSize: 14 }}>{r.label}</Text>
                      {!narrow() && tab() === 1 ? <Text class={muted} style={{ fontSize: 11 }}>{r.sid}</Text> : null}
                    </View>
                    {narrow() && selected() === r.id ? <Detail row={r} stream={tab() === 1} open={() => openSession(r.sid)} /> : null}
                  </View>
                ))}
                {more() ? <Button label="加载更早的记录" variant="ghost" onPress={() => { following.set(false); void refresh(true); }} /> : null}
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
            {tab() === 2 ? "运行日志由 NSH 管理，仅显示安全摘要。" : "连续上报合并显示，保留异常和恢复记录。"}
          </Text>
        </View>
      )}
    </View>
  );
}
