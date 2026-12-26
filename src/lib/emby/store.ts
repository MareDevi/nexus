import { traceConnection } from "../diagnostics";
import { signal } from "nsh";
import { ConfigStore, DeviceInfo, LanDiscovery, SecretStore } from "nexus-native";
import {
  hydratePlaybackPreferences,
  snapshotPlaybackPreferences,
  type PlaybackPreferences,
} from "../../features/player/preferences";
import {
  hydrateThemePreferences,
  loadCustomThemesFromJsonList,
  snapshotThemePreferences,
  type ThemePreferences,
} from "../../theme/store";
import {
  changeTrackerSource,
  hydrateTrackerPreferences,
  registerTrackerPersistHook,
  snapshotTrackerPreferences,
} from "../trackers/store";
import type { TrackerPreferences } from "../trackers/types";
import {
  authenticateByName,
  fetchUserViews,
  normalizeServerUrl,
  parseDiscoveredServers,
  pingEmbyServer,
} from "./client";
import type { DiscoveredEmbyServer, EmbyLibraryView, EmbyServerConfig } from "./types";

interface PersistedNexusConfig {
  deviceId: string;
  activeServerId: string | null;
  servers: EmbyServerConfig[];
  theme: ThemePreferences;
  playback?: PlaybackPreferences;
  trackers?: TrackerPreferences;
}

export const savedServers = signal<EmbyServerConfig[]>([]);
export const activeServerId = signal<string | null>(null);
export const activeLibraryViews = signal<EmbyLibraryView[]>([]);
export const discoveredServers = signal<DiscoveredEmbyServer[]>([]);
export const deviceIdSignal = signal<string>(DeviceInfo.generateDeviceId());
export const deviceNameSignal = signal<string>(DeviceInfo.deviceName());

function secretKeyForServer(serverId: string): string {
  return `emby:${serverId}`;
}

export function activeServer(): EmbyServerConfig | null {
  const id = activeServerId();
  if (!id) return null;
  return savedServers().find((s) => s.id === id) ?? null;
}

export function persistAppConfig(): void {
  const payload: PersistedNexusConfig = {
    deviceId: deviceIdSignal(),
    activeServerId: activeServerId(),
    servers: savedServers(),
    theme: snapshotThemePreferences(),
    playback: snapshotPlaybackPreferences(),
    trackers: snapshotTrackerPreferences(),
  };
  ConfigStore.writeConfig(JSON.stringify(payload, null, 2));
}

registerTrackerPersistHook(persistAppConfig, activeServer);

export function bootstrapAppState(): void {
  loadCustomThemesFromJsonList(ConfigStore.listCustomThemes());

  const raw = ConfigStore.readConfig();
  if (!raw.trim()) {
    hydrateThemePreferences(null);
    hydratePlaybackPreferences(null);
    hydrateTrackerPreferences(null);
    return;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<PersistedNexusConfig>;
    if (typeof parsed.deviceId === "string" && parsed.deviceId.trim()) {
      deviceIdSignal.set(parsed.deviceId);
    }
    if (Array.isArray(parsed.servers)) {
      savedServers.set(parsed.servers);
    }
    if (typeof parsed.activeServerId === "string") {
      activeServerId.set(parsed.activeServerId);
    }
    hydrateThemePreferences(parsed.theme);
    hydratePlaybackPreferences(parsed.playback);
    hydrateTrackerPreferences(parsed.trackers);
  } catch {
    hydrateThemePreferences(null);
    hydratePlaybackPreferences(null);
    hydrateTrackerPreferences(null);
  }
}

export function scanLanEmbyServers(timeoutMs = 800): DiscoveredEmbyServer[] {
  const raw = LanDiscovery.discoverEmbyServers(timeoutMs);
  const found = parseDiscoveredServers(raw);
  discoveredServers.set(found);
  return found;
}

export async function connectAndSaveServer(
  rawUrl: string,
  username: string,
  password: string,
  customName?: string,
): Promise<EmbyServerConfig> {
  return traceConnection(async () => {
    const normalizedUrl = normalizeServerUrl(rawUrl);
    const { info, latencyMs } = await pingEmbyServer(normalizedUrl);
    const auth = await authenticateByName(
      normalizedUrl,
      username,
      password,
      deviceIdSignal(),
      deviceNameSignal(),
    );

    const serverId = auth.ServerId || info.Id;
    const resolvedName = customName?.trim() || info.ServerName || normalizedUrl;
    const server: EmbyServerConfig = {
      id: serverId,
      name: resolvedName,
      url: normalizedUrl,
      userId: auth.User.Id,
      username: auth.User.Name || username.trim(),
      version: info.Version,
      lastLatencyMs: latencyMs,
    };

    const views = await fetchUserViews(
      server.url,
      server.userId,
      auth.AccessToken,
      deviceIdSignal(),
      deviceNameSignal(),
    );
    if (!SecretStore.setSecret(secretKeyForServer(serverId), auth.AccessToken)) {
      throw new Error("无法保存服务器凭证");
    }
    const current = activeServer();
    if (current?.id !== server.id || current.userId !== server.userId) changeTrackerSource();
    const others = savedServers().filter((s) => s.id !== serverId);
    savedServers.set([server, ...others]);
    activeServerId.set(serverId);
    persistAppConfig();

    activeLibraryViews.set(views);
    return server;
  });
}

export async function activateSavedServer(serverId: string): Promise<boolean> {
  return traceConnection(async () => {
    const target = savedServers().find((s) => s.id === serverId);
    if (!target) return false;
    const token = SecretStore.getSecret(secretKeyForServer(serverId));
    if (!token) {
      throw new Error("该服务器的登录凭证已失效，请重新输入密码连接");
    }
    const views = await fetchUserViews(
      target.url,
      target.userId,
      token,
      deviceIdSignal(),
      deviceNameSignal(),
    );
    if (activeServerId() !== serverId) changeTrackerSource();
    activeServerId.set(serverId);
    activeLibraryViews.set(views);
    persistAppConfig();
    return true;
  });
}

export function removeSavedServer(serverId: string): void {
  SecretStore.deleteSecret(secretKeyForServer(serverId));
  const next = savedServers().filter((s) => s.id !== serverId);
  savedServers.set(next);
  if (activeServerId() === serverId) {
    changeTrackerSource();
    activeServerId.set(null);
    activeLibraryViews.set([]);
  }
  persistAppConfig();
}

export function disconnectActiveServer(): void {
  changeTrackerSource();
  activeServerId.set(null);
  activeLibraryViews.set([]);
  persistAppConfig();
}
