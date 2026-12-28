export type MediaServerKind = "emby" | "jellyfin";

export function resolveServerKind(
  target?: { kind?: MediaServerKind } | MediaServerKind | null,
): MediaServerKind {
  if (!target) return "emby";
  if (typeof target === "string") return target === "jellyfin" ? "jellyfin" : "emby";
  return target.kind === "jellyfin" ? "jellyfin" : "emby";
}

export interface ServerRoute {
  id: string;
  name: string;
  url: string;
  isLocal?: boolean;
  priority?: number;
}

export type RouteMode = "auto" | "pinned";

export interface RouteRuntimeMetrics {
  verified: boolean;
  verifiedServerId?: string;
  apiLatencyMs?: number;
  ttfbMs?: number;
  throughputMbps?: number;
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  cooldownUntil?: number;
  lastCheckedAt?: number;
  lastError?: string | null;
}

export interface MediaServerConfig {
  id: string;
  externalId?: string;
  kind?: MediaServerKind;
  name: string;
  url: string;
  routes?: ServerRoute[];
  routeMode?: RouteMode;
  pinnedRouteId?: string;
  userId: string;
  credentialId?: string;
  username: string;
  version?: string;
  lastLatencyMs?: number;
}

export interface MediaPublicSystemInfo {
  Id: string;
  ServerName: string;
  Version: string;
  ProductName?: string;
  LocalAddress?: string;
}

export interface MediaAuthResponse {
  AccessToken: string;
  ServerId: string;
  User: {
    Id: string;
    Name: string;
  };
}

export interface MediaLibraryView {
  Id: string;
  Name: string;
  CollectionType?: string;
  ChildCount?: number;
  ImageTags?: Record<string, string>;
}

export interface DiscoveredMediaServer {
  id: string;
  name: string;
  address: string;
  kind?: MediaServerKind;
}

export interface MediaPingResult {
  info: MediaPublicSystemInfo;
  latencyMs: number;
}
