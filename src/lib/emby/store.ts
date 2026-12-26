import { traceConnection } from "../diagnostics";
import { signal } from "nsh";
import { LanDiscovery, SecretStore } from "nexus-native";
import { activeServer, activeServerId, savedServers, deviceIdSignal, deviceNameSignal, persistAppConfig } from "../config";
import { changeTrackerSource } from "../trackers/store";
export { activeServer, activeServerId, savedServers, deviceIdSignal, deviceNameSignal } from "../config";
import {
  authenticateByName,
  fetchUserViews,
  normalizeServerUrl,
  parseDiscoveredServers,
  pingEmbyServer,
} from "./client";
import type { DiscoveredEmbyServer, EmbyLibraryView, EmbyServerConfig } from "./types";

export const activeLibraryViews = signal<EmbyLibraryView[]>([]);
export const discoveredServers = signal<DiscoveredEmbyServer[]>([]);
function secretKeyForServer(serverId: string): string {
  return `emby:${serverId}`;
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
