import { invalidateSnapshots } from "./snapshots";
import { traceConnection } from "../diagnostics";
import { t } from "nsh/i18n";
import { toast } from "nsh-shadcn";
import { signal } from "nsh";
import { LanDiscovery, SecretStore } from "nexus-native";
import { activeServer, activeServerId, savedServers, deviceIdSignal, deviceNameSignal, writeProfile } from "../config";
import { changeTrackerSource, snapshotTrackerPreferences } from "../trackers/store";
export { activeServer, activeServerId, savedServers, deviceIdSignal, deviceNameSignal } from "../config";
import {
  authenticateByName,
  fetchUserViews,
  normalizeServerUrl,
  parseDiscoveredServers,
  pingEmbyServer,
} from "./client";
import type { DiscoveredEmbyServer, EmbyLibraryView, EmbyServerConfig } from "./types";
import { shouldReauthenticateOnEdit } from "../../features/servers/serverEdit";

export const activeLibraryViews = signal<EmbyLibraryView[]>([]);
export const discoveredServers = signal<DiscoveredEmbyServer[]>([]);

let endSourceSession: (() => void) | undefined;

export function registerSourceTeardown(teardown: () => void): void {
  endSourceSession = teardown;
}

function secretKeyForServer(server: EmbyServerConfig): string {
  return server.credentialId ? `source-emby-${server.credentialId}` : `emby:${server.id}`;
}

export function serverToken(server: EmbyServerConfig): string {
  return SecretStore.getSecret(secretKeyForServer(server));
}

function commitSelection(servers: EmbyServerConfig[], target: EmbyServerConfig | null, views: EmbyLibraryView[]): boolean {
  const previous = activeServer();
  const changed = previous?.id !== target?.id || previous?.userId !== target?.userId;
  const trackers = snapshotTrackerPreferences();
  if (changed) {
    const { bindings, retryQueue } = trackers;
    if (Object.keys(bindings).length || retryQueue.length) {
      trackers.pending = [...(trackers.pending ?? []), { bindings, retryQueue }];
    }
    trackers.bindings = {};
    trackers.bindingOwners = {};
    trackers.retryQueue = [];
  }
  if (!writeProfile(servers, target?.id ?? null, trackers)) return false;
  if (previous !== target) endSourceSession?.();
  if (changed) changeTrackerSource();
  savedServers.set(servers);
  activeServerId.set(target?.id ?? null);
  activeLibraryViews.set(views);
  return true;
}

function clearCredential(server: EmbyServerConfig): void {
  const key = secretKeyForServer(server);
  if (!SecretStore.deleteSecret(key) || SecretStore.getSecret(key)) {
    toast(t("emby.clearCredentialFailed"));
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
      credentialId: crypto.randomUUID(),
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
    const key = secretKeyForServer(server);
    const previous = savedServers().find(s => s.id === serverId);
    const others = savedServers().filter(s => s.id !== serverId);
    try {
      if (!SecretStore.setSecret(key, auth.AccessToken) || serverToken(server) !== auth.AccessToken) {
        throw new Error(t("emby.saveCredentialFailed"));
      }
      if (!commitSelection([server, ...others], server, views)) {
        throw new Error(t("emby.saveConnectionFailed"));
      }
    } catch (error) {
      clearCredential(server);
      throw error;
    }
    if (previous?.credentialId) clearCredential(previous);
    if (SecretStore.usesFallback(key)) toast(t("emby.secretFallback"));
    return server;
  });
}

export async function updateSavedServer(
  serverId: string,
  rawUrl: string,
  username: string,
  password: string,
  customName?: string,
): Promise<{ server: EmbyServerConfig; switchedActive: boolean }> {
  const existing = savedServers().find((s) => s.id === serverId);
  if (!existing) {
    const created = await connectAndSaveServer(rawUrl, username, password, customName);
    return { server: created, switchedActive: true };
  }

  const wasActive = activeServerId() === serverId;

  if (!shouldReauthenticateOnEdit(existing, rawUrl, username, password)) {
    const resolvedName = customName?.trim() || existing.name;
    const updated: EmbyServerConfig = { ...existing, name: resolvedName };
    const nextServers = savedServers().map((s) => (s.id === serverId ? updated : s));
    if (!writeProfile(nextServers, activeServerId(), snapshotTrackerPreferences())) {
      throw new Error(t("emby.saveConnectionFailed"));
    }
    savedServers.set(nextServers);
    return { server: updated, switchedActive: false };
  }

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
    const resolvedName = customName?.trim() || info.ServerName || existing.name;
    const updated: EmbyServerConfig = {
      ...existing,
      credentialId: crypto.randomUUID(),
      name: resolvedName,
      url: normalizedUrl,
      userId: auth.User.Id,
      username: auth.User.Name || username.trim(),
      version: info.Version,
      lastLatencyMs: latencyMs,
    };
    const views = await fetchUserViews(
      updated.url,
      updated.userId,
      auth.AccessToken,
      deviceIdSignal(),
      deviceNameSignal(),
    );
    const key = secretKeyForServer(updated);
    const nextServers = savedServers().map((s) => (s.id === serverId ? updated : s));
    try {
      if (!SecretStore.setSecret(key, auth.AccessToken) || serverToken(updated) !== auth.AccessToken) {
        throw new Error(t("emby.saveCredentialFailed"));
      }
      if (wasActive || !activeServerId()) {
        if (!commitSelection(nextServers, updated, views)) {
          throw new Error(t("emby.saveConnectionFailed"));
        }
      } else {
        if (!writeProfile(nextServers, activeServerId(), snapshotTrackerPreferences())) {
          throw new Error(t("emby.saveConnectionFailed"));
        }
        savedServers.set(nextServers);
      }
    } catch (error) {
      clearCredential(updated);
      throw error;
    }
    if (existing.credentialId) clearCredential(existing);
    if (SecretStore.usesFallback(key)) toast(t("emby.secretFallback"));
    return { server: updated, switchedActive: wasActive || !activeServerId() };
  });
}

export async function activateSavedServer(serverId: string): Promise<boolean> {
  return traceConnection(async () => {
    const target = savedServers().find((s) => s.id === serverId);
    if (!target) return false;
    const token = serverToken(target);
    if (!token) {
      throw new Error(t("emby.credentialExpired"));
    }
    const views = await fetchUserViews(
      target.url,
      target.userId,
      token,
      deviceIdSignal(),
      deviceNameSignal(),
    );
    if (!savedServers().includes(target)) return false;
    if (!commitSelection(savedServers(), target, views)) {
      throw new Error(t("emby.saveActiveServerFailed"));
    }
    return true;
  });
}

export function removeSavedServer(serverId: string): void {
  const removed = savedServers().find(s => s.id === serverId);
  if (!removed) return;
  const next = savedServers().filter(s => s.id !== serverId);
  const target = activeServerId() === serverId ? null : activeServer();
  if (!commitSelection(next, target, target ? activeLibraryViews() : [])) {
    toast(t("emby.saveConfigFailed"));
    return;
  }
  invalidateSnapshots(removed, true);
  clearCredential(removed);
}

export function disconnectActiveServer(): boolean {
  if (commitSelection(savedServers(), null, [])) return true;
  toast(t("emby.saveConfigKeptConnection"));
  return false;
}
