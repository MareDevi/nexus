import type { MediaServerConfig, MediaServerKind, RouteMode, ServerRoute } from "./mediabrowser/types";

export type SyncScope = "global" | "device";

export interface SourceConfigMap {
  emby: {
    url: string;
    username: string;
    version?: string;
    lastLatencyMs?: number;
    routes?: ServerRoute[];
    routeMode?: RouteMode;
    pinnedRouteId?: string;
  };
  jellyfin: {
    url: string;
    username: string;
    version?: string;
    lastLatencyMs?: number;
    routes?: ServerRoute[];
    routeMode?: RouteMode;
    pinnedRouteId?: string;
  };
  plex: {
    connections: Array<{ uri: string; local: boolean; relay?: boolean }>;
    username?: string;
    product?: string;
  };
  local: {
    roots: string[];
    watchFs: boolean;
    ignorePatterns?: string[];
    scraper?: { provider: string; lang: string };
  };
  webdav: {
    url: string;
    rootPath: string;
    username?: string;
    tlsVerify?: boolean;
    customHeaders?: Record<string, string>;
  };
  cloud_115: {
    rootCid: string;
    rootPath?: string;
    rateLimit?: { qps: number; concurrency: number };
    proxyUrl?: string;
    userAgent?: string;
  };
  openlist: {
    url: string;
    rootPath: string;
    username?: string;
    signUrls?: boolean;
  };
}

export type KnownSourceKind = keyof SourceConfigMap;

export interface SourceRecord<TConfig = Record<string, unknown>> {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  sortOrder: number;
  externalId?: string | null;
  accountId?: string | null;
  credentialId?: string | null;
  syncScope: SyncScope;
  platformScope?: string | null;
  configVersion: number;
  config: TConfig;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
}

export interface SourceSchemaDefinition<TConfig = Record<string, unknown>> {
  kind: string;
  defaultSyncScope: SyncScope;
  currentConfigVersion: number;
  validate(config: unknown): config is TConfig;
  migrate?(config: Record<string, unknown>, fromVersion: number): TConfig;
}

const registry = new Map<string, SourceSchemaDefinition<any>>();

export function registerSourceSchema<K extends KnownSourceKind>(
  definition: SourceSchemaDefinition<SourceConfigMap[K]> & { kind: K },
): void;
export function registerSourceSchema<TConfig = Record<string, unknown>>(
  definition: SourceSchemaDefinition<TConfig>,
): void;
export function registerSourceSchema(definition: SourceSchemaDefinition<any>): void {
  registry.set(definition.kind, definition);
}

export function getSourceSchema(kind: string): SourceSchemaDefinition<any> | undefined {
  return registry.get(kind);
}

export function registeredSourceKinds(): string[] {
  return [...registry.keys()];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidServerRoute(value: unknown): value is ServerRoute {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    typeof value.name === "string" &&
    isNonEmptyString(value.url)
  );
}

function sanitizePersistedRoutes(routes?: ServerRoute[]): ServerRoute[] | undefined {
  if (!Array.isArray(routes) || routes.length === 0) return undefined;
  const seen = new Set<string>();
  const cleaned: ServerRoute[] = [];
  for (const r of routes) {
    if (!isValidServerRoute(r)) continue;
    const id = r.id.trim();
    const url = r.url.trim();
    if (!id || !url || seen.has(id)) continue;
    seen.add(id);
    const entry: ServerRoute = {
      id,
      name: r.name.trim() || url,
      url,
    };
    if (typeof r.isLocal === "boolean") entry.isLocal = r.isLocal;
    if (typeof r.priority === "number" && Number.isFinite(r.priority)) {
      entry.priority = Math.round(r.priority);
    }
    cleaned.push(entry);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function isMediaBrowserConfig(value: unknown): value is SourceConfigMap["emby"] {
  if (!isRecord(value) || !isNonEmptyString(value.url) || typeof value.username !== "string") {
    return false;
  }
  if (value.routes !== undefined) {
    if (!Array.isArray(value.routes) || !value.routes.every(isValidServerRoute)) {
      return false;
    }
  }
  if (value.routeMode !== undefined && value.routeMode !== "auto" && value.routeMode !== "pinned") {
    return false;
  }
  return true;
}

registerSourceSchema({
  kind: "emby",
  defaultSyncScope: "global",
  currentConfigVersion: 2,
  validate: isMediaBrowserConfig,
});

registerSourceSchema({
  kind: "jellyfin",
  defaultSyncScope: "global",
  currentConfigVersion: 2,
  validate: isMediaBrowserConfig,
});

registerSourceSchema({
  kind: "plex",
  defaultSyncScope: "global",
  currentConfigVersion: 1,
  validate: (value): value is SourceConfigMap["plex"] =>
    isRecord(value) &&
    Array.isArray(value.connections) &&
    value.connections.every((c) => isRecord(c) && isNonEmptyString(c.uri)),
});

registerSourceSchema({
  kind: "local",
  defaultSyncScope: "device",
  currentConfigVersion: 1,
  validate: (value): value is SourceConfigMap["local"] =>
    isRecord(value) &&
    Array.isArray(value.roots) &&
    value.roots.every(isNonEmptyString) &&
    typeof value.watchFs === "boolean",
});

registerSourceSchema({
  kind: "webdav",
  defaultSyncScope: "global",
  currentConfigVersion: 1,
  validate: (value): value is SourceConfigMap["webdav"] =>
    isRecord(value) && isNonEmptyString(value.url) && typeof value.rootPath === "string",
});

registerSourceSchema({
  kind: "cloud_115",
  defaultSyncScope: "global",
  currentConfigVersion: 1,
  validate: (value): value is SourceConfigMap["cloud_115"] =>
    isRecord(value) && typeof value.rootCid === "string",
});

registerSourceSchema({
  kind: "openlist",
  defaultSyncScope: "global",
  currentConfigVersion: 1,
  validate: (value): value is SourceConfigMap["openlist"] =>
    isRecord(value) && isNonEmptyString(value.url) && typeof value.rootPath === "string",
});

export function validateSourceRecord(record: SourceRecord): boolean {
  if (!isNonEmptyString(record.id) || !isNonEmptyString(record.kind) || !isNonEmptyString(record.name)) {
    return false;
  }
  const schema = getSourceSchema(record.kind);
  // Preserve unknown source kinds cleanly for forward compatibility
  if (!schema) return isRecord(record.config);
  return schema.validate(record.config);
}

export function isMediaServerKind(kind: string): kind is MediaServerKind {
  return kind === "emby" || kind === "jellyfin";
}

export function sourceRecordToMediaServer(record: SourceRecord): MediaServerConfig | null {
  if (!isMediaServerKind(record.kind) || !isMediaBrowserConfig(record.config)) {
    return null;
  }
  if (!isNonEmptyString(record.accountId)) {
    return null;
  }
  const routes = sanitizePersistedRoutes(record.config.routes);
  return {
    id: record.id,
    externalId: record.externalId ?? undefined,
    kind: record.kind,
    name: record.name,
    url: record.config.url,
    routes,
    routeMode: record.config.routeMode,
    pinnedRouteId: record.config.pinnedRouteId,
    userId: record.accountId,
    credentialId: record.credentialId ?? undefined,
    username: record.config.username,
    version: record.config.version,
    lastLatencyMs: record.config.lastLatencyMs,
  };
}

export function mediaServerToSourceRecord(
  server: MediaServerConfig,
  existing?: SourceRecord | null,
  sortOrder = 0,
): SourceRecord<SourceConfigMap["emby"]> {
  const now = Date.now();
  const kind: MediaServerKind = server.kind === "jellyfin" ? "jellyfin" : "emby";
  const routes = sanitizePersistedRoutes(server.routes);
  return {
    id: server.id,
    kind,
    name: server.name,
    enabled: existing?.enabled ?? true,
    sortOrder: existing?.sortOrder ?? sortOrder,
    externalId: server.externalId ?? existing?.externalId ?? null,
    accountId: server.userId,
    credentialId: server.credentialId ?? null,
    syncScope: existing?.syncScope ?? "global",
    platformScope: existing?.platformScope ?? null,
    configVersion: routes ? 2 : 1,
    config: {
      url: server.url,
      username: server.username,
      version: server.version,
      lastLatencyMs: server.lastLatencyMs,
      ...(routes ? { routes } : {}),
      ...(server.routeMode ? { routeMode: server.routeMode } : {}),
      ...(server.pinnedRouteId ? { pinnedRouteId: server.pinnedRouteId } : {}),
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    deletedAt: null,
  };
}
