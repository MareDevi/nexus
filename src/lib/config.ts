import type { SourceKind } from "../sources";
import { setLocale, t } from "nsh/i18n";
import { signal } from "nsh";
import { ConfigStore, DeviceInfo } from "nexus-native";
import { toast } from "nsh-shadcn";
import { resolveServerKind, type EmbyServerConfig } from "./emby/types";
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

export interface ActiveServerRef {
  kind: SourceKind;
  id: string;
}

interface PersistedNexusConfig {
  locale?: Language;
  deviceId: string;
  activeServerId: string | null;
  activeServerRef: ActiveServerRef | null;
  servers: EmbyServerConfig[];
  theme: ThemePreferences;
  playback?: PlaybackPreferences;
  trackers?: TrackerPreferences;
  hiddenHomeLibraries?: Record<string, string[]>;
}

export const savedServers = signal<EmbyServerConfig[]>([]);
export const activeServerRef = signal<ActiveServerRef | null>(null);
export const activeServerId = signal<string | null>(null);
export const hiddenHomeLibraries = signal<Record<string, string[]>>({});
export const deviceIdSignal = signal<string>(DeviceInfo.generateDeviceId());
export const deviceNameSignal = signal<string>(DeviceInfo.deviceName());

export function setActiveServerRef(ref: ActiveServerRef | null): void {
  activeServerRef.set(ref);
  activeServerId.set(ref?.id ?? null);
}

export function isServerActive(server: Pick<EmbyServerConfig, "id" | "kind">): boolean {
  const ref = activeServerRef();
  if (!ref) return false;
  return ref.id === server.id && ref.kind === resolveServerKind(server);
}

export function activeHiddenHomeLibraryIds(): Set<string> {
  const serverId = activeServerId();
  if (!serverId) return new Set();
  return new Set(hiddenHomeLibraries()[serverId] ?? []);
}

export function setHomeLibraryVisible(libraryId: string, visible: boolean): void {
  const serverId = activeServerId();
  if (!serverId) return;
  const current = hiddenHomeLibraries();
  const prevList = current[serverId] ?? [];
  const nextSet = new Set(prevList);
  if (visible) nextSet.delete(libraryId);
  else nextSet.add(libraryId);
  const nextMap = { ...current, [serverId]: [...nextSet] };
  hiddenHomeLibraries.set(nextMap);
  if (!persistAppConfig()) hiddenHomeLibraries.set(current);
}

export function showAllHomeLibraries(): void {
  const serverId = activeServerId();
  if (!serverId) return;
  const current = hiddenHomeLibraries();
  if (!(current[serverId]?.length)) return;
  const nextMap = { ...current, [serverId]: [] };
  hiddenHomeLibraries.set(nextMap);
  if (!persistAppConfig()) hiddenHomeLibraries.set(current);
}

export function activeServer(): EmbyServerConfig | null {
  const ref = activeServerRef();
  if (!ref) return null;
  return (
    savedServers().find((s) => s.id === ref.id && resolveServerKind(s) === ref.kind) ?? null
  );
}

export interface Profile {
  version: 2;
  app: Omit<PersistedNexusConfig, "servers" | "activeServerId" | "activeServerRef">;
  sources: {
    emby: EmbyServerConfig[];
    jellyfin?: EmbyServerConfig[];
    active: ActiveServerRef | null;
  };
}

let writable = true;

function isValidSourceKind(kind: unknown): kind is SourceKind {
  return kind === "emby" || kind === "jellyfin";
}

export function encodeProfile(
  servers: EmbyServerConfig[],
  active: ActiveServerRef | null,
  trackers: TrackerPreferences,
): Profile {
  const emby: EmbyServerConfig[] = [];
  const jellyfin: EmbyServerConfig[] = [];
  for (const server of servers) {
    const kind = resolveServerKind(server);
    const normalized: EmbyServerConfig = { ...server, kind };
    if (kind === "jellyfin") jellyfin.push(normalized);
    else emby.push(normalized);
  }
  const sourcesPayload: Profile["sources"] = {
    emby,
    active,
  };
  if (jellyfin.length > 0) {
    sourcesPayload.jellyfin = jellyfin;
  }
  return {
    version: 2,
    app: {
      locale: language(),
      deviceId: deviceIdSignal(),
      theme: snapshotThemePreferences(),
      playback: snapshotPlaybackPreferences(),
      trackers,
      hiddenHomeLibraries: hiddenHomeLibraries(),
    },
    sources: sourcesPayload,
  };
}

export function writeProfile(
  servers: EmbyServerConfig[],
  active: ActiveServerRef | string | null,
  trackers: TrackerPreferences,
): boolean {
  if (!writable) return false;
  let resolvedActive: ActiveServerRef | null = null;
  if (typeof active === "string") {
    const matched = servers.find((s) => s.id === active);
    resolvedActive = matched ? { kind: resolveServerKind(matched), id: matched.id } : null;
  } else if (active) {
    resolvedActive = active;
  }
  const profile = encodeProfile(servers, resolvedActive, trackers);
  return ConfigStore.writeProfile(JSON.stringify(profile, null, 2));
}

export function persistAppConfig(): boolean {
  if (!writeProfile(savedServers(), activeServerRef(), snapshotTrackerPreferences())) {
    toast(t("config.saveFailed"));
    return false;
  }
  return true;
}

registerTrackerPersistHook(persistAppConfig, activeServer);

function validateServerBucket(
  rawList: unknown,
  kind: SourceKind,
  seenKeys: Set<string>,
): EmbyServerConfig[] {
  if (!Array.isArray(rawList)) throw new Error(t("config.invalidSources"));
  const result: EmbyServerConfig[] = [];
  for (const server of rawList) {
    if (
      ![server?.id, server?.url, server?.userId].every(
        (v) => typeof v === "string" && v.trim(),
      )
    ) {
      throw new Error(t("config.invalidSourceIdentity"));
    }
    const key = `${kind}:${server.id}`;
    if (seenKeys.has(key)) throw new Error(t("config.invalidSourceIdentity"));
    if (
      server.credentialId !== undefined &&
      (typeof server.credentialId !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(server.credentialId))
    ) {
      throw new Error(t("config.invalidCredentialRef"));
    }
    seenKeys.add(key);
    result.push({ ...server, kind });
  }
  return result;
}

export function decodeProfile(raw: string, legacy: boolean): Partial<PersistedNexusConfig> {
  const data = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(t("config.invalidFormat"));
  }
  if (
    !legacy &&
    (data.version !== 2 ||
      !data.app ||
      !Array.isArray(data.sources?.emby) ||
      (data.sources.jellyfin !== undefined && !Array.isArray(data.sources.jellyfin)) ||
      (data.sources.active != null && !isValidSourceKind(data.sources.active.kind)))
  ) {
    throw new Error(t("config.unsupportedVersion"));
  }

  const seenKeys = new Set<string>();
  const embyServers = validateServerBucket(
    legacy ? (data.servers ?? []) : data.sources.emby,
    "emby",
    seenKeys,
  );
  const jellyfinServers =
    !legacy && data.sources.jellyfin
      ? validateServerBucket(data.sources.jellyfin, "jellyfin", seenKeys)
      : [];
  const servers = [...embyServers, ...jellyfinServers];

  let resolvedActive: ActiveServerRef | null = null;
  if (legacy) {
    if (typeof data.activeServerId === "string" && data.activeServerId) {
      resolvedActive = { kind: "emby", id: data.activeServerId };
    }
  } else if (data.sources.active != null) {
    resolvedActive = { kind: data.sources.active.kind, id: data.sources.active.id };
  }

  if (resolvedActive != null && !seenKeys.has(`${resolvedActive.kind}:${resolvedActive.id}`)) {
    throw new Error(t("config.activeSourceMissing"));
  }

  return {
    ...(legacy ? data : data.app),
    servers,
    activeServerRef: resolvedActive,
    activeServerId: resolvedActive?.id ?? null,
  };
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
    if (typeof parsed.deviceId === "string" && parsed.deviceId.trim()) {
      deviceIdSignal.set(parsed.deviceId);
    }
    savedServers.set(parsed.servers ?? []);
    setActiveServerRef(parsed.activeServerRef ?? null);
    if (parsed.hiddenHomeLibraries && typeof parsed.hiddenHomeLibraries === "object") {
      hiddenHomeLibraries.set(parsed.hiddenHomeLibraries);
    } else {
      hiddenHomeLibraries.set({});
    }
    hydrateThemePreferences(parsed.theme);
    hydratePlaybackPreferences(parsed.playback);
    const migratedSecrets = hydrateTrackerPreferences(parsed.trackers);
    if (migratedSecrets || (!profile && raw)) persistAppConfig();
  } catch {
    writable = false;
    savedServers.set([]);
    setActiveServerRef(null);
    hydrateThemePreferences(null);
    hydratePlaybackPreferences(null);
    hydrateTrackerPreferences(null);
    toast(t("config.loadFailed"));
  }
}
