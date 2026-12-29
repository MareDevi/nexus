import { deviceIdSignal, deviceNameSignal, savedServers } from "../config";
import { readTokenCredential } from "../credentials";
import { resolveActiveRouteUrl } from "../mediabrowser/routes";
import { sources } from "../../sources";
import { sourceAccountKey, type SourceIdentity } from "../../sources/catalog";
import type { EmbySessionAuth } from "./media";
import { resolveServerKind, type EmbyServerConfig } from "./types";

export interface ResolvedSourceSession {
  server: EmbyServerConfig;
  identity: SourceIdentity;
  session: EmbySessionAuth;
  routeUrl: string;
  accountGeneration: number;
}

const accountGenerations = new Map<string, number>();
const sourceGenerations = new Map<string, number>();

export function getAccountGeneration(sourceId: string, userId: string): number {
  const sourceGen = sourceGenerations.get(sourceId) ?? 0;
  const accountGen = accountGenerations.get(sourceAccountKey({ sourceId, userId })) ?? 0;
  return sourceGen + accountGen;
}

export function invalidateAccountGeneration(sourceId: string, userId?: string): void {
  if (userId === undefined) {
    sourceGenerations.set(sourceId, (sourceGenerations.get(sourceId) ?? 0) + 1);
    return;
  }
  const key = sourceAccountKey({ sourceId, userId });
  accountGenerations.set(key, (accountGenerations.get(key) ?? 0) + 1);
}

export function resetAccountGenerations(): void {
  accountGenerations.clear();
  sourceGenerations.clear();
}

export function resolveServerForSource(
  ref: Pick<SourceIdentity, "sourceId"> & { userId?: string },
): EmbyServerConfig | null {
  return (
    savedServers().find(
      (server) =>
        server.id === ref.sourceId &&
        (ref.userId === undefined || server.userId === ref.userId),
    ) ?? null
  );
}

export function resolveSourceSession(
  ref: Pick<SourceIdentity, "sourceId"> & { userId?: string },
): ResolvedSourceSession | null {
  const server = resolveServerForSource(ref);
  if (!server) return null;
  const token = readTokenCredential(server.credentialId);
  if (!token) return null;
  const serverKind = resolveServerKind(server);
  const routeUrl = resolveActiveRouteUrl(server);
  const identity: SourceIdentity = {
    sourceId: server.id,
    sourceName: server.name,
    serverKind,
    userId: server.userId,
  };
  const session: EmbySessionAuth = {
    kind: serverKind,
    url: routeUrl,
    userId: server.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  };
  return {
    server,
    identity,
    session,
    routeUrl,
    accountGeneration: getAccountGeneration(server.id, server.userId),
  };
}

export function isSourceSessionAlive(
  ref: Pick<SourceIdentity, "sourceId" | "userId">,
  generation: number,
): boolean {
  const server = resolveServerForSource(ref);
  if (!server) return false;
  if (!readTokenCredential(server.credentialId)) return false;
  return getAccountGeneration(ref.sourceId, ref.userId) === generation;
}

export function openCatalogForSource(
  ref: Pick<SourceIdentity, "sourceId"> & { userId?: string },
) {
  const resolved = resolveSourceSession(ref);
  if (!resolved) return null;
  return sources[resolved.identity.serverKind].openCatalog(resolved.session, resolved.identity);
}
