import { invalidateSnapshots } from "./snapshots";
import { invalidateAccountGeneration } from "./sourceSession";
import { traceConnection } from "../diagnostics";
import { t } from "nsh/i18n";
import { toast } from "nsh-shadcn";
import { computed, signal } from "nsh";
import { LanDiscovery } from "nexus-native";
import {
  activeServer,
  activeServerRef,
  deviceIdSignal,
  deviceNameSignal,
  isServerActive,
  persistActiveSourceRef,
  removeSourceRecord,
  savedServers,
  saveMediaServer,
} from "../config";
import {
  credentialUsesFallback,
  deleteCredential,
  readTokenCredential,
  saveCredential,
} from "../credentials";
import { changeTrackerSource } from "../trackers/store";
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
  type RouteMode,
  type ServerRoute,
} from "./types";
import {
  normalizeServerRoutes,
  probeServerRoutes,
  resolveActiveRouteUrl,
  setActiveRouteForServer,
} from "../mediabrowser/routes";
import { shouldReauthenticateOnEdit } from "./account";
import { isMusicLibraryView } from "../mediabrowser/music";

export { isMusicLibraryView };

export const activeLibraryViews = signal<EmbyLibraryView[]>([]);
export const activeVideoLibraryViews = computed(() =>
  activeLibraryViews().filter((view) => !isMusicLibraryView(view)),
);
export const hasAnyVideoLibrary = computed(() => activeVideoLibraryViews().length > 0);
export const discoveredServers = signal<DiscoveredEmbyServer[]>([]);

let endSourceSession: (() => void) | undefined;

export function registerSourceTeardown(teardown: () => void): void {
  endSourceSession = teardown;
}

export interface DeletedMediaServer {
  server: EmbyServerConfig;
  wasActive: boolean;
}

let sourceDeletedHandler: ((event: DeletedMediaServer) => void) | undefined;

export function registerSourceDeletedHandler(
  handler: ((event: DeletedMediaServer) => void) | undefined,
): void {
  sourceDeletedHandler = handler;
}

let mediaServerDeletePersister: (sourceId: string) => boolean = removeSourceRecord;

export function setMediaServerDeletionDepsForTest(
  overrides: { persistDelete?: ((sourceId: string) => boolean) | null } | null = {},
): void {
  mediaServerDeletePersister = overrides?.persistDelete ?? removeSourceRecord;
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

function sameServerAccount(
  a: Pick<EmbyServerConfig, "externalId" | "userId" | "kind">,
  externalId: string,
  userId: string,
  kind: MediaServerKind,
): boolean {
  return (
    resolveServerKind(a) === kind &&
    a.externalId === externalId &&
    a.userId === userId
  );
}

export function serverToken(server: EmbyServerConfig): string {
  return readTokenCredential(server.credentialId);
}

function commitSelection(
  target: EmbyServerConfig | null,
  views: EmbyLibraryView[],
): boolean {
  const previous = activeServer();
  const changed =
    previous?.id !== target?.id ||
    previous?.userId !== target?.userId ||
    resolveServerKind(previous) !== resolveServerKind(target);
  const nextRef = target ? { kind: resolveServerKind(target), id: target.id } : null;
  if (!persistActiveSourceRef(nextRef)) return false;
  if (previous !== target) endSourceSession?.();
  if (changed) changeTrackerSource(target?.id ?? null);
  activeLibraryViews.set(views);
  return true;
}

function clearCredential(server: EmbyServerConfig): void {
  if (!deleteCredential(server.credentialId)) {
    toast(t("emby.clearCredentialFailed"));
  }
}

export async function scanLanMediaServers(timeoutMs = 800): Promise<DiscoveredEmbyServer[]> {
  const raw = await LanDiscovery.discoverMediaServers(timeoutMs);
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

    const externalServerId = auth.ServerId || info.Id;
    const resolvedName = customName?.trim() || info.ServerName || normalizedUrl;
    const previous = savedServers().find((s) =>
      sameServerAccount(s, externalServerId, auth.User.Id, kind),
    );
    const credentialId = crypto.randomUUID();
    const server: EmbyServerConfig = {
      id: previous?.id ?? crypto.randomUUID(),
      externalId: externalServerId,
      kind,
      credentialId,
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

    let savedServer = false;
    try {
      if (!saveCredential(credentialId, { type: "token", token: auth.AccessToken })) {
        throw new Error(t("emby.saveCredentialFailed"));
      }
      if (!saveMediaServer(server)) {
        throw new Error(t("emby.saveConnectionFailed"));
      }
      savedServer = true;
      if (!commitSelection(server, views)) {
        throw new Error(t("emby.saveConnectionFailed"));
      }
    } catch (error) {
      if (savedServer) {
        if (previous) {
          saveMediaServer(previous);
        } else {
          removeSourceRecord(server.id);
        }
      }
      clearCredential(server);
      throw error;
    }
    if (previous) {
      invalidateAccountGeneration(previous.id, previous.userId);
    }
    if (previous?.credentialId && previous.credentialId !== credentialId) {
      clearCredential(previous);
    }
    if (credentialUsesFallback(credentialId)) toast(t("emby.secretFallback"));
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
    if (!saveMediaServer(updated)) {
      throw new Error(t("emby.saveConnectionFailed"));
    }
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
    const credentialId = crypto.randomUUID();
    const updated: EmbyServerConfig = {
      ...existing,
      externalId: auth.ServerId || info.Id || existing.externalId,
      kind: serverKind,
      credentialId,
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
    const shouldActivate = wasActive || !activeServerRef();
    let savedServer = false;
    try {
      if (!saveCredential(credentialId, { type: "token", token: auth.AccessToken })) {
        throw new Error(t("emby.saveCredentialFailed"));
      }
      if (!saveMediaServer(updated)) {
        throw new Error(t("emby.saveConnectionFailed"));
      }
      savedServer = true;
      if (shouldActivate && !commitSelection(updated, views)) {
        throw new Error(t("emby.saveConnectionFailed"));
      }
    } catch (error) {
      if (savedServer) {
        saveMediaServer(existing);
      }
      clearCredential(updated);
      throw error;
    }
    invalidateAccountGeneration(existing.id, existing.userId);
    if (existing.credentialId && existing.credentialId !== credentialId) {
      clearCredential(existing);
    }
    if (credentialUsesFallback(credentialId)) toast(t("emby.secretFallback"));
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
    let effectiveUrl = resolveActiveRouteUrl(target);
    if (normalizeServerRoutes(target).length > 1) {
      const probed = await probeServerRoutes(target);
      effectiveUrl = probed.activeRoute.url;
    }
    const views = await fetchUserViews(
      effectiveUrl,
      target.userId,
      token,
      deviceIdSignal(),
      deviceNameSignal(),
      fetch,
      serverKind,
    );
    if (!savedServers().some((s) => s.id === target.id)) return false;
    if (!commitSelection(target, views)) {
      throw new Error(t("emby.saveActiveServerFailed"));
    }
    return true;
  });
}

export function updateServerRoutes(
  serverId: string,
  routes: ServerRoute[],
  routeMode: RouteMode = "auto",
  pinnedRouteId?: string,
  kind?: MediaServerKind,
): EmbyServerConfig | null {
  const existing = savedServers().find((s) => sameServer(s, serverId, kind));
  if (!existing) return null;
  const cleaned = normalizeServerRoutes({ url: existing.url, routes });
  const primaryUrl = cleaned[0]?.url ?? existing.url;
  const resolvedPinned =
    routeMode === "pinned" && pinnedRouteId && cleaned.some((r) => r.id === pinnedRouteId)
      ? pinnedRouteId
      : undefined;
  const updated: EmbyServerConfig = {
    ...existing,
    url: primaryUrl,
    routes: cleaned,
    routeMode: resolvedPinned ? "pinned" : "auto",
    pinnedRouteId: resolvedPinned,
  };
  if (!saveMediaServer(updated)) {
    toast(t("emby.saveConfigFailed"));
    return null;
  }
  if (resolvedPinned) {
    setActiveRouteForServer(updated.id, resolvedPinned, { auto: false });
  }
  if (cleaned.length > 1) {
    void probeServerRoutes(updated);
  }
  return updated;
}

export function deleteMediaServer(
  serverId: string,
  kind?: MediaServerKind,
): DeletedMediaServer | null {
  const removed = savedServers().find((s) => sameServer(s, serverId, kind));
  if (!removed) return null;
  const wasActive = isServerActive(removed);
  if (!mediaServerDeletePersister(removed.id)) {
    toast(t("emby.saveConfigFailed"));
    return null;
  }
  invalidateAccountGeneration(removed.id, removed.userId);
  invalidateSnapshots(removed, true);
  clearCredential(removed);
  if (wasActive) {
    endSourceSession?.();
    activeLibraryViews.set([]);
  }
  const event = { server: removed, wasActive };
  sourceDeletedHandler?.(event);
  return event;
}

export function disconnectActiveServer(): boolean {
  if (commitSelection(null, [])) return true;
  toast(t("emby.saveConfigKeptConnection"));
  return false;
}
