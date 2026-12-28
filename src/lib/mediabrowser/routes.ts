import { signal } from "nsh";
import type { FetchLike } from "../http";
import { normalizeServerUrl, pingServer } from "./client";
import {
  resolveServerKind,
  type MediaServerConfig,
  type RouteRuntimeMetrics,
  type ServerRoute,
} from "./types";

export const AUTO_SWITCH_COOLDOWN_MS = 15_000;
const BACKOFF_STEPS_MS = [10_000, 30_000, 90_000, 300_000] as const;

/** Runtime-only route health metrics, keyed by `${serverId}:${routeId}`. Never persisted. */
export const routeMetricsMap = signal<Record<string, RouteRuntimeMetrics>>({});
/** Currently selected route id per server id. */
export const activeRouteMap = signal<Record<string, string>>({});
/** Timestamp of the last automatic route switch per server id (for cooldown). */
const lastAutoSwitchAt = new Map<string, number>();

export function routeMetricsKey(serverId: string, routeId: string): string {
  return `${serverId}:${routeId}`;
}

export function resetRouteRuntimeState(): void {
  routeMetricsMap.set({});
  activeRouteMap.set({});
  lastAutoSwitchAt.clear();
}

export function normalizeServerRoutes(
  server: Pick<MediaServerConfig, "url" | "routes">,
): ServerRoute[] {
  const result: ServerRoute[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();

  const pushRoute = (candidate: ServerRoute) => {
    let cleanUrl: string;
    try {
      cleanUrl = normalizeServerUrl(candidate.url);
    } catch {
      return;
    }
    const id = candidate.id.trim();
    if (!id || seenIds.has(id) || seenUrls.has(cleanUrl)) return;
    seenIds.add(id);
    seenUrls.add(cleanUrl);
    result.push({
      id,
      name: candidate.name.trim() || cleanUrl,
      url: cleanUrl,
      ...(typeof candidate.isLocal === "boolean" ? { isLocal: candidate.isLocal } : {}),
      ...(typeof candidate.priority === "number" && Number.isFinite(candidate.priority)
        ? { priority: Math.round(candidate.priority) }
        : {}),
    });
  };

  if (Array.isArray(server.routes) && server.routes.length > 0) {
    for (const r of server.routes) {
      pushRoute(r);
    }
  }

  // Always ensure the primary server.url is represented
  try {
    const primaryUrl = normalizeServerUrl(server.url);
    if (!seenUrls.has(primaryUrl)) {
      result.unshift({
        id: seenIds.has("primary") ? `primary-${result.length + 1}` : "primary",
        name: "Primary",
        url: primaryUrl,
        priority: 0,
      });
    }
  } catch {
    // Ignore invalid legacy URL
  }

  return result;
}

export function getRouteMetrics(serverId: string, routeId: string): RouteRuntimeMetrics | null {
  return routeMetricsMap()[routeMetricsKey(serverId, routeId)] ?? null;
}

function patchRouteMetrics(
  serverId: string,
  routeId: string,
  updater: (prev: RouteRuntimeMetrics) => RouteRuntimeMetrics,
): RouteRuntimeMetrics {
  const key = routeMetricsKey(serverId, routeId);
  const current = routeMetricsMap();
  const prev: RouteRuntimeMetrics = current[key] ?? {
    verified: false,
    successCount: 0,
    failureCount: 0,
    consecutiveFailures: 0,
  };
  const next = updater(prev);
  routeMetricsMap.set({ ...current, [key]: next });
  return next;
}

export function computeBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  const idx = Math.min(consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[idx] ?? BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1];
}

export function isRouteInCooldown(metrics: RouteRuntimeMetrics | null, now = Date.now()): boolean {
  return Boolean(metrics?.cooldownUntil && metrics.cooldownUntil > now);
}

/**
 * Multi-dimensional route scoring (higher is better).
 * Prioritizes verified identity, real media throughput over raw ping latency,
 * low failure rate, LAN bonus when healthy, and user-assigned priority.
 */
export function scoreRoute(
  route: ServerRoute,
  metrics: RouteRuntimeMetrics | null,
  now = Date.now(),
): number {
  let score = 0;

  if (metrics) {
    if (!metrics.verified && metrics.lastCheckedAt) {
      return -1_000_000;
    }
    if (isRouteInCooldown(metrics, now)) {
      score -= 50_000;
    }

    // Throughput dominates streaming quality: log-scaled up to ~600 pts
    const throughput =
      typeof metrics.throughputMbps === "number" && Number.isFinite(metrics.throughputMbps)
        ? Math.max(0, metrics.throughputMbps)
        : null;
    if (throughput !== null) {
      score += Math.min(600, Math.log2(throughput + 1) * 95);
    }

    // Latency & TTFB penalty (modest compared to real throughput)
    const latency = metrics.apiLatencyMs ?? 150;
    const ttfb = metrics.ttfbMs ?? latency;
    score -= Math.min(250, latency * 0.35 + ttfb * 0.25);

    // LAN bonus when reachable with low latency
    if (route.isLocal && latency < 80 && !metrics.lastError) {
      score += 120;
    }

    // Failure rate penalty
    const total = metrics.successCount + metrics.failureCount;
    if (total > 0) {
      const failureRate = metrics.failureCount / total;
      score -= failureRate * 400;
    }
  } else if (route.isLocal) {
    score += 40;
  }

  // User-configured priority (smaller number = higher priority)
  const prio = typeof route.priority === "number" ? route.priority : 10;
  score -= prio * 12;

  return score;
}

export interface ProbeRouteResult {
  route: ServerRoute;
  ok: boolean;
  identityMismatch: boolean;
  metrics: RouteRuntimeMetrics;
}

/**
 * Probes a single route WITHOUT sending authentication tokens.
 * Verifies `/System/Info/Public` server Id against `server.externalId` to enforce auth isolation.
 */
export async function probeRoute(
  server: Pick<MediaServerConfig, "id" | "externalId" | "kind">,
  route: ServerRoute,
  fetcher: FetchLike = fetch,
  now = Date.now(),
): Promise<ProbeRouteResult> {
  const kind = resolveServerKind(server);
  try {
    const res = await pingServer(route.url, kind, fetcher);
    const remoteId = res.info.Id?.trim() ?? "";
    const expectedId = server.externalId?.trim() ?? "";
    if (expectedId && remoteId && remoteId !== expectedId) {
      const metrics = patchRouteMetrics(server.id, route.id, (prev) => {
        const consecutiveFailures = prev.consecutiveFailures + 1;
        return {
          ...prev,
          verified: false,
          verifiedServerId: remoteId,
          failureCount: prev.failureCount + 1,
          consecutiveFailures,
          cooldownUntil: now + computeBackoffMs(consecutiveFailures),
          lastCheckedAt: now,
          lastError: `Server identity mismatch (expected ${expectedId}, got ${remoteId})`,
        };
      });
      return { route, ok: false, identityMismatch: true, metrics };
    }

    const metrics = patchRouteMetrics(server.id, route.id, (prev) => ({
      ...prev,
      verified: true,
      verifiedServerId: remoteId || expectedId || undefined,
      apiLatencyMs: res.latencyMs,
      ttfbMs: res.latencyMs,
      successCount: prev.successCount + 1,
      consecutiveFailures: 0,
      cooldownUntil: undefined,
      lastCheckedAt: now,
      lastError: null,
    }));
    return { route, ok: true, identityMismatch: false, metrics };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const metrics = patchRouteMetrics(server.id, route.id, (prev) => {
      const consecutiveFailures = prev.consecutiveFailures + 1;
      return {
        ...prev,
        failureCount: prev.failureCount + 1,
        consecutiveFailures,
        cooldownUntil: now + computeBackoffMs(consecutiveFailures),
        lastCheckedAt: now,
        lastError: detail,
      };
    });
    return { route, ok: false, identityMismatch: false, metrics };
  }
}

export function recordRouteThroughputSample(
  serverId: string,
  routeId: string,
  mbps: number,
  now = Date.now(),
): void {
  if (!Number.isFinite(mbps) || mbps <= 0) return;
  patchRouteMetrics(serverId, routeId, (prev) => {
    const smoothed =
      typeof prev.throughputMbps === "number" && Number.isFinite(prev.throughputMbps)
        ? prev.throughputMbps * 0.65 + mbps * 0.35
        : mbps;
    return {
      ...prev,
      throughputMbps: Math.round(smoothed * 100) / 100,
      lastCheckedAt: now,
    };
  });
}

export function recordRoutePlaybackFailure(
  serverId: string,
  routeId: string,
  reason: string,
  now = Date.now(),
): RouteRuntimeMetrics {
  return patchRouteMetrics(serverId, routeId, (prev) => {
    const consecutiveFailures = prev.consecutiveFailures + 1;
    return {
      ...prev,
      failureCount: prev.failureCount + 1,
      consecutiveFailures,
      cooldownUntil: now + computeBackoffMs(consecutiveFailures),
      lastCheckedAt: now,
      lastError: reason,
    };
  });
}

export function setActiveRouteForServer(
  serverId: string,
  routeId: string,
  options?: { auto?: boolean; now?: number },
): void {
  const current = activeRouteMap();
  if (current[serverId] !== routeId) {
    activeRouteMap.set({ ...current, [serverId]: routeId });
  }
  if (options?.auto) {
    lastAutoSwitchAt.set(serverId, options.now ?? Date.now());
  }
}

export function resolveActiveRoute(server: MediaServerConfig): ServerRoute {
  const routes = normalizeServerRoutes(server);
  const fallback: ServerRoute = routes[0] ?? {
    id: "primary",
    name: "Primary",
    url: server.url,
  };

  if (server.routeMode === "pinned" && server.pinnedRouteId) {
    const pinned = routes.find((r) => r.id === server.pinnedRouteId);
    if (pinned) return pinned;
  }

  const activeId = activeRouteMap()[server.id];
  if (activeId) {
    const active = routes.find((r) => r.id === activeId);
    if (active) return active;
  }

  return fallback;
}

export function resolveActiveRouteUrl(server: MediaServerConfig): string {
  return resolveActiveRoute(server).url;
}

export function selectBestRoute(
  server: MediaServerConfig,
  options?: { excludeRouteId?: string; requireVerified?: boolean; now?: number },
): ServerRoute | null {
  const now = options?.now ?? Date.now();
  const routes = normalizeServerRoutes(server).filter(
    (r) => !options?.excludeRouteId || r.id !== options.excludeRouteId,
  );
  if (routes.length === 0) return null;

  const scored = routes
    .map((route) => {
      const metrics = getRouteMetrics(server.id, route.id);
      return { route, metrics, score: scoreRoute(route, metrics, now) };
    })
    .filter((entry) => {
      if (options?.requireVerified) {
        return Boolean(entry.metrics?.verified) && !isRouteInCooldown(entry.metrics, now);
      }
      return entry.score > -500_000;
    });

  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.route ?? null;
}

/**
 * Concurrently probes all configured routes for `server` and updates the active route
 * in auto mode while respecting identity verification and switch cooldown.
 */
export async function probeServerRoutes(
  server: MediaServerConfig,
  options?: { fetcher?: FetchLike; forceSwitch?: boolean; now?: number },
): Promise<{ results: ProbeRouteResult[]; activeRoute: ServerRoute }> {
  const fetcher = options?.fetcher ?? fetch;
  const now = options?.now ?? Date.now();
  const routes = normalizeServerRoutes(server);

  const results = await Promise.all(
    routes.map((route) => probeRoute(server, route, fetcher, now)),
  );

  const currentActive = resolveActiveRoute(server);
  if (server.routeMode === "pinned") {
    return { results, activeRoute: currentActive };
  }

  const currentMetrics = getRouteMetrics(server.id, currentActive.id);
  const currentHealthy = Boolean(currentMetrics?.verified) && !isRouteInCooldown(currentMetrics, now);
  const lastSwitch = lastAutoSwitchAt.get(server.id);
  const inSwitchCooldown =
    !options?.forceSwitch &&
    currentHealthy &&
    lastSwitch !== undefined &&
    now - lastSwitch < AUTO_SWITCH_COOLDOWN_MS;

  if (!inSwitchCooldown) {
    const best = selectBestRoute(server, { requireVerified: true, now });
    if (best && best.id !== currentActive.id) {
      setActiveRouteForServer(server.id, best.id, { auto: true, now });
      return { results, activeRoute: best };
    }
    if (best) {
      setActiveRouteForServer(server.id, best.id, { auto: false, now });
      return { results, activeRoute: best };
    }
  }

  return { results, activeRoute: currentActive };
}

/**
 * Rewrites a media/subtitle URL from one route base URL to another,
 * preserving sub-path reverse proxies and query parameters.
 */
export function rewriteUrlBase(rawUrl: string, fromBase: string, toBase: string): string {
  try {
    const cleanFrom = normalizeServerUrl(fromBase);
    const cleanTo = normalizeServerUrl(toBase);
    if (rawUrl.startsWith(cleanFrom)) {
      return `${cleanTo}${rawUrl.slice(cleanFrom.length)}`;
    }
    const parsedRaw = new URL(rawUrl);
    const parsedFrom = new URL(cleanFrom);
    if (parsedRaw.origin === parsedFrom.origin) {
      const fromPath = parsedFrom.pathname.replace(/\/+$/, "");
      if (!fromPath || parsedRaw.pathname.startsWith(fromPath)) {
        const suffixPath = fromPath ? parsedRaw.pathname.slice(fromPath.length) : parsedRaw.pathname;
        return `${cleanTo}${suffixPath}${parsedRaw.search}${parsedRaw.hash}`;
      }
    }
  } catch {
    // Fall through and return original URL
  }
  return rawUrl;
}
