import { invalidateSnapshots } from "./snapshots";
import { traceConnection } from "../diagnostics";
import { t } from "nsh/i18n";
import { toast } from "nsh-shadcn";
import { signal } from "nsh";
import { LanDiscovery, SecretStore } from "nexus-native";
import {
  activeServer,
  activeServerId,
  activeServerRef,
  deviceIdSignal,
  deviceNameSignal,
  isServerActive,
  savedServers,
  setActiveServerRef,
  writeProfile,
} from "../config";
import { changeTrackerSource, snapshotTrackerPreferences } from "../trackers/store";
export {
  activeServer,
  activeServerId,
  activeServerRef,
  deviceIdSignal,
  deviceNameSignal,
  isServerActive,
  savedServers,
} from "../config";
import {
  authenticateByName,
  fetchUserViews,
  normalizeServerUrl,
  parseDiscoveredServers,
  pingServer,
} from "./client";
import {
  resolveServerKind,
  type DiscoveredEmbyServer,
  type EmbyLibraryView,
  type EmbyServerConfig,
  type MediaServerKind,
} from "./types";
import { shouldReauthenticateOnEdit } from "../../features/servers/serverEdit";

export const activeLibraryViews = signal<EmbyLibraryView[]>([]);
export const discoveredServers = signal<DiscoveredEmbyServer[]>([]);

let endSourceSession: (() => void) | undefined;

export function registerSourceTeardown(teardown: () => void): void {
  endSourceSession = teardown;
}

function sameServer(
  a: Pick<EmbyServerConfig, "id" | "kind">,
  id: string,
  kind?: MediaServerKind,
): boolean {
  if (a.id !== id) return false;
  if (!kind) return true;
  return resolveServerKind(a) === kind;
}

function secretKeyForServer(server: EmbyServerConfig): string {
  const kind = resolveServerKind(server);
  if (server.credentialId) return `source-${kind}-${server.credentialId}`;
  return kind === "emby" ? `emby:${server.id}` : `${kind}:${server.id}`;
}

export function serverToken(server: EmbyServerConfig): string {
  return SecretStore.getSecret(secretKeyForServer(server));
}

function commitSelection(
  servers: EmbyServerConfig[],
  target: EmbyServerConfig | null,
  views: EmbyLibraryView[],
): boolean {
  const previous = activeServer();
  const changed =
    previous?.id !== target?.id ||
    previous?.userId !== target?.userId ||
    resolveServerKind(previous) !== resolveServerKind(target);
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
  const nextRef = target ? { kind: resolveServerKind(target), id: target.id } : null;
  if (!writeProfile(servers, nextRef, trackers)) return false;
  if (previous !== target) endSourceSession?.();
  if (changed) changeTrackerSource();
  savedServers.set(servers);
  setActiveServerRef(nextRef);
  activeLibraryViews.set(views);
  return true;
}

function clearCredential(server: EmbyServerConfig): void {
  const key = secretKeyForServer(server);
  if (!SecretStore.deleteSecret(key) || SecretStore.getSecret(key)) {
    toast(t("emby.clearCredentialFailed"));
  }
}

export function scanLanMediaServers(timeoutMs = 800): DiscoveredEmbyServer[] {
  const raw = LanDiscovery.discoverMediaServers(timeoutMs);
  const found = parseDiscoveredServers(raw);
  discoveredServers.set(found);
  return found;
}

export const scanLanEmbyServers = scanLanMediaServers;

export async function connectAndSaveServer(
  rawUrl: string,
  username: string,
  password: string,
  customName?: string,
  kind: MediaServerKind = "emby",
): Promise<EmbyServerConfig> {
  return traceConnection(async () => {
    const normalizedUrl = normalizeServerUrl(rawUrl);
    const { info, latencyMs } = await pingServer(normalizedUrl, kind);
    const auth = await authenticateByName(
      normalizedUrl,
      username,
      password,
      deviceIdSignal(),
      deviceNameSignal(),
      fetch,
      kind,
    );

    const serverId = auth.ServerId || info.Id;
    const resolvedName = customName?.trim() || info.ServerName || normalizedUrl;
    const server: EmbyServerConfig = {
      id: serverId,
      kind,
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
      fetch,
      kind,
    );
    const key = secretKeyForServer(server);
    const previous = savedServers().find((s) => sameServer(s, serverId, kind));
    const others = savedServers().filter((s) => !sameServer(s, serverId, kind));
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
  kind?: MediaServerKind,
): Promise<{ server: EmbyServerConfig; switchedActive: boolean }> {
  const existing = savedServers().find((s) => sameServer(s, serverId, kind));
  if (!existing) {
    const created = await connectAndSaveServer(rawUrl, username, password, customName, kind ?? "emby");
    return { server: created, switchedActive: true };
  }

  const serverKind = resolveServerKind(existing);
  const wasActive = isServerActive(existing);

  if (!shouldReauthenticateOnEdit(existing, rawUrl, username, password)) {
    const resolvedName = customName?.trim() || existing.name;
    const updated: EmbyServerConfig = { ...existing, kind: serverKind, name: resolvedName };
    const nextServers = savedServers().map((s) => (sameServer(s, serverId, serverKind) ? updated : s));
    if (!writeProfile(nextServers, activeServerRef(), snapshotTrackerPreferences())) {
      throw new Error(t("emby.saveConnectionFailed"));
    }
    savedServers.set(nextServers);
    return { server: updated, switchedActive: false };
  }

  return traceConnection(async () => {
    const normalizedUrl = normalizeServerUrl(rawUrl);
    const { info, latencyMs } = await pingServer(normalizedUrl, serverKind);
    const auth = await authenticateByName(
      normalizedUrl,
      username,
      password,
      deviceIdSignal(),
      deviceNameSignal(),
      fetch,
      serverKind,
    );
    const resolvedName = customName?.trim() || info.ServerName || existing.name;
    const updated: EmbyServerConfig = {
      ...existing,
      kind: serverKind,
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
      fetch,
      serverKind,
    );
    const key = secretKeyForServer(updated);
    const nextServers = savedServers().map((s) => (sameServer(s, serverId, serverKind) ? updated : s));
    const shouldActivate = wasActive || !activeServerRef();
    try {
      if (!SecretStore.setSecret(key, auth.AccessToken) || serverToken(updated) !== auth.AccessToken) {
        throw new Error(t("emby.saveCredentialFailed"));
      }
      if (shouldActivate) {
        if (!commitSelection(nextServers, updated, views)) {
          throw new Error(t("emby.saveConnectionFailed"));
        }
      } else {
        if (!writeProfile(nextServers, activeServerRef(), snapshotTrackerPreferences())) {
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
    return { server: updated, switchedActive: shouldActivate };
  });
}

export async function activateSavedServer(
  serverId: string,
  kind?: MediaServerKind,
): Promise<boolean> {
  return traceConnection(async () => {
    const target = savedServers().find((s) => sameServer(s, serverId, kind));
    if (!target) return false;
    const token = serverToken(target);
    if (!token) {
      throw new Error(t("emby.credentialExpired"));
    }
    const serverKind = resolveServerKind(target);
    const views = await fetchUserViews(
      target.url,
      target.userId,
      token,
      deviceIdSignal(),
      deviceNameSignal(),
      fetch,
      serverKind,
    );
    if (!savedServers().includes(target)) return false;
    if (!commitSelection(savedServers(), target, views)) {
      throw new Error(t("emby.saveActiveServerFailed"));
    }
    return true;
  });
}

export function removeSavedServer(serverId: string, kind?: MediaServerKind): void {
  const removed = savedServers().find((s) => sameServer(s, serverId, kind));
  if (!removed) return;
  const removedKind = resolveServerKind(removed);
  const next = savedServers().filter((s) => !sameServer(s, serverId, removedKind));
  const target = isServerActive(removed) ? null : activeServer();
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
