import type { SourceKind } from "../sources";
import { setLocale } from "nsh/i18n";
import { signal } from "nsh";
import { ConfigStore, DeviceInfo } from "nexus-native";
import { toast } from "nsh-shadcn";
import type { EmbyServerConfig } from "./emby/types";
import {
  hydratePlaybackPreferences,
  snapshotPlaybackPreferences,
  type PlaybackPreferences,
} from "../features/player/preferences";
import {
  hydrateThemePreferences,
  loadCustomThemesFromJsonList,
  snapshotThemePreferences,
  type ThemePreferences,
} from "../theme/store";
import {
  hydrateTrackerPreferences,
  registerTrackerPersistHook,
  snapshotTrackerPreferences,
} from "./trackers/store";
import type { TrackerPreferences } from "./trackers/types";

type Language = "zh-CN" | "en" | null;
export const language = signal<Language>(null);

export function changeLanguage(next: Language): void {
  const previous = language();
  language.set(next);
  if (persistAppConfig()) setLocale(next);
  else language.set(previous);
}

interface PersistedNexusConfig {
  locale?: Language;
  deviceId: string;
  activeServerId: string | null;
  servers: EmbyServerConfig[];
  theme: ThemePreferences;
  playback?: PlaybackPreferences;
  trackers?: TrackerPreferences;
}

export const savedServers = signal<EmbyServerConfig[]>([]);
export const activeServerId = signal<string | null>(null);
export const deviceIdSignal = signal<string>(DeviceInfo.generateDeviceId());
export const deviceNameSignal = signal<string>(DeviceInfo.deviceName());

export function activeServer(): EmbyServerConfig | null {
  const id = activeServerId();
  if (!id) return null;
  return savedServers().find((s) => s.id === id) ?? null;
}

interface Profile {
  version: 2;
  app: Omit<PersistedNexusConfig, "servers" | "activeServerId">;
  sources: { emby: EmbyServerConfig[]; active: { kind: SourceKind; id: string } | null };
}

let writable = true;

export function writeProfile(servers: EmbyServerConfig[], activeId: string | null, trackers: TrackerPreferences): boolean {
  if (!writable) return false;
  const profile: Profile = {
    version: 2,
    app: {
      locale: language(),
      deviceId: deviceIdSignal(),
      theme: snapshotThemePreferences(),
      playback: snapshotPlaybackPreferences(),
      trackers,
    },
    sources: { emby: servers, active: activeId ? { kind: "emby", id: activeId } : null },
  };
  return ConfigStore.writeProfile(JSON.stringify(profile, null, 2));
}

export function persistAppConfig(): boolean {
  if (!writeProfile(savedServers(), activeServerId(), snapshotTrackerPreferences())) {
    toast("配置未保存，请检查配置文件和目录权限");
    return false;
  }
  return true;
}

registerTrackerPersistHook(persistAppConfig, activeServer);

function decodeProfile(raw: string, legacy: boolean): Partial<PersistedNexusConfig> {
  const data = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("配置格式错误");
  if (!legacy && (data.version !== 2 || !data.app || !Array.isArray(data.sources?.emby) ||
      (data.sources.active != null && data.sources.active.kind !== "emby"))) {
    throw new Error("不支持的配置版本");
  }
  const servers = legacy ? data.servers ?? [] : data.sources.emby;
  const activeId = legacy ? data.activeServerId : data.sources.active?.id;
  const ids = new Set<string>();
  if (!Array.isArray(servers)) throw new Error("来源列表错误");
  for (const server of servers) {
    if (![server?.id, server?.url, server?.userId].every(v => typeof v === "string" && v.trim()) ||
        ids.has(server.id)) throw new Error("来源身份错误");
    if (server.credentialId !== undefined && (typeof server.credentialId !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(server.credentialId))) {
      throw new Error("凭证引用错误");
    }
    ids.add(server.id);
  }
  if (activeId != null && !ids.has(activeId)) throw new Error("当前来源不存在");
  return { ...(legacy ? data : data.app), servers, activeServerId: activeId ?? null };
}

export function bootstrapAppState(): void {
  loadCustomThemesFromJsonList(ConfigStore.listCustomThemes());
  const profile = ConfigStore.readProfile();
  const raw = profile || ConfigStore.readConfig();
  try {
    const parsed = raw ? decodeProfile(raw, !profile) : {};
    const preferred = parsed.locale === undefined && raw ? "zh-CN" : parsed.locale;
    language.set(preferred === "zh-CN" || preferred === "en" ? preferred : null);
    setLocale(language());
    if (typeof parsed.deviceId === "string" && parsed.deviceId.trim()) deviceIdSignal.set(parsed.deviceId);
    savedServers.set(parsed.servers ?? []);
    activeServerId.set(parsed.activeServerId ?? null);
    hydrateThemePreferences(parsed.theme);
    hydratePlaybackPreferences(parsed.playback);
    const migratedSecrets = hydrateTrackerPreferences(parsed.trackers);
    if (migratedSecrets || (!profile && raw)) persistAppConfig();
  } catch {
    writable = false;
    savedServers.set([]);
    activeServerId.set(null);
    hydrateThemePreferences(null);
    hydratePlaybackPreferences(null);
    hydrateTrackerPreferences(null);
    toast("配置读取失败，已保留原文件并暂停保存");
  }
}
