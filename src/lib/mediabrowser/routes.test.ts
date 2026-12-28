import { expect, test } from "nsh/test";
import {
  AUTO_SWITCH_COOLDOWN_MS,
  computeBackoffMs,
  getRouteMetrics,
  normalizeServerRoutes,
  probeRoute,
  probeServerRoutes,
  recordRoutePlaybackFailure,
  recordRouteThroughputSample,
  resetRouteRuntimeState,
  resolveActiveRoute,
  rewriteUrlBase,
  scoreRoute,
  selectBestRoute,
} from "./routes";
import type { MediaServerConfig } from "./types";

function makeServer(overrides: Partial<MediaServerConfig> = {}): MediaServerConfig {
  return {
    id: "srv-1",
    externalId: "emby-real-id",
    kind: "emby",
    name: "Home",
    url: "https://hk.example.com",
    userId: "u-1",
    username: "alice",
    routes: [
      { id: "hk", name: "HK Proxy", url: "https://hk.example.com", priority: 1 },
      { id: "us", name: "US Direct", url: "https://us.example.com", priority: 2 },
    ],
    ...overrides,
  };
}

test("normalizeServerRoutes migrates legacy single url and deduplicates routes", () => {
  const legacy = normalizeServerRoutes({ url: "https://a.example.com/" });
  expect(legacy.length).toBe(1);
  expect(legacy[0]?.id).toBe("primary");
  expect(legacy[0]?.url).toBe("https://a.example.com");

  const deduped = normalizeServerRoutes({
    url: "https://a.example.com",
    routes: [
      { id: "r1", name: "A", url: "https://a.example.com/" },
      { id: "r2", name: "Dup", url: "https://a.example.com" },
      { id: "r3", name: "B", url: "https://b.example.com/emby" },
    ],
  });
  expect(deduped.map((r) => r.id)).toEqual(["r1", "r3"]);
});

test("probeRoute enforces server identity verification without sending credentials", async () => {
  resetRouteRuntimeState();
  const server = makeServer();
  const seenHeaders: Array<HeadersInit | undefined> = [];

  const mismatchFetcher = async (_input: string | URL, init?: RequestInit) => {
    seenHeaders.push(init?.headers);
    return new Response(
      JSON.stringify({
        Id: "wrong-server-id",
        ServerName: "Evil Clone",
        Version: "4.8.0",
        ProductName: "Emby Server",
      }),
      { status: 200 },
    );
  };

  const res = await probeRoute(server, server.routes![1]!, mismatchFetcher, 1000);
  expect(res.ok).toBe(false);
  expect(res.identityMismatch).toBe(true);
  expect(res.metrics.verified).toBe(false);
  expect(res.metrics.cooldownUntil).toBe(1000 + computeBackoffMs(1));
  const hdrs = (seenHeaders[0] ?? {}) as Record<string, string>;
  expect(hdrs["X-Emby-Token"]).toBeUndefined();
  expect(hdrs["Authorization"]).toBeUndefined();
});

test("scoreRoute favors higher real throughput over raw low ping latency", () => {
  resetRouteRuntimeState();
  const hk = { id: "hk", name: "HK Proxy", url: "https://hk.example.com", priority: 1 };
  const us = { id: "us", name: "US Direct", url: "https://us.example.com", priority: 2 };

  const hkScore = scoreRoute(
    hk,
    {
      verified: true,
      apiLatencyMs: 30,
      ttfbMs: 30,
      throughputMbps: 24, // 3 MB/s
      successCount: 5,
      failureCount: 0,
      consecutiveFailures: 0,
    },
    5000,
  );
  const usScore = scoreRoute(
    us,
    {
      verified: true,
      apiLatencyMs: 180,
      ttfbMs: 180,
      throughputMbps: 400, // 50 MB/s
      successCount: 5,
      failureCount: 0,
      consecutiveFailures: 0,
    },
    5000,
  );
  expect(usScore).toBeGreaterThan(hkScore);
});

test("probeServerRoutes respects switch cooldown, exponential backoff, and pinned mode", async () => {
  resetRouteRuntimeState();
  const server = makeServer();

  const okFetcher = async () =>
    new Response(
      JSON.stringify({
        Id: "emby-real-id",
        ServerName: "Home",
        Version: "4.8.0",
        ProductName: "Emby Server",
      }),
      { status: 200 },
    );

  // Give US much higher throughput before probing
  recordRouteThroughputSample(server.id, "hk", 20, 1000);
  recordRouteThroughputSample(server.id, "us", 350, 1000);

  const first = await probeServerRoutes(server, { fetcher: okFetcher, now: 2000 });
  expect(first.activeRoute.id).toBe("us");

  // Even if HK suddenly gets higher throughput within cooldown, stay on US
  recordRouteThroughputSample(server.id, "hk", 800, 3000);
  const withinCooldown = await probeServerRoutes(server, { fetcher: okFetcher, now: 5000 });
  expect(withinCooldown.activeRoute.id).toBe("us");

  // After cooldown passes, switch to HK
  const afterCooldown = await probeServerRoutes(server, {
    fetcher: okFetcher,
    now: 2000 + AUTO_SWITCH_COOLDOWN_MS + 100,
  });
  expect(afterCooldown.activeRoute.id).toBe("hk");

  // Failure triggers exponential backoff and excludes route from fallback selection
  const fail1 = recordRoutePlaybackFailure(server.id, "hk", "timeout", 30_000);
  expect(fail1.cooldownUntil).toBe(30_000 + computeBackoffMs(1));
  const fail2 = recordRoutePlaybackFailure(server.id, "hk", "timeout", 31_000);
  expect(fail2.cooldownUntil).toBe(31_000 + computeBackoffMs(2));
  expect(getRouteMetrics(server.id, "hk")?.consecutiveFailures).toBe(2);

  const fallback = selectBestRoute(server, { requireVerified: true, now: 32_000 });
  expect(fallback?.id).toBe("us");

  // Pinned mode always honors pinnedRouteId
  const pinnedServer = makeServer({ routeMode: "pinned", pinnedRouteId: "hk" });
  expect(resolveActiveRoute(pinnedServer).id).toBe("hk");
});

test("rewriteUrlBase preserves sub-path reverse proxies and query parameters", () => {
  expect(
    rewriteUrlBase(
      "https://hk.example.com/media/emby/Videos/123/stream?Static=true&api_key=abc",
      "https://hk.example.com/media",
      "https://us.example.com:8920",
    ),
  ).toBe("https://us.example.com:8920/emby/Videos/123/stream?Static=true&api_key=abc");
});
