import { t } from "nsh/i18n";
import type { FetchLike } from "../http";
import type {
  DiscoveredEmbyServer,
  EmbyAuthResponse,
  EmbyLibraryView,
  EmbyPingResult,
  EmbyPublicSystemInfo,
} from "./types";

export type { FetchLike } from "../http";

const CLIENT_NAME = "Nexus";
const CLIENT_VERSION = "1.0.0";

export type ServerProtocol = "http://" | "https://";

export interface ParsedServerInput {
  protocol?: ServerProtocol;
  host: string;
  port?: string;
}

/**
 * Parses a pasted/typed server address (like Tsukimi):
 * e.g. "https://emby.example.net:8920/media" -> { protocol: "https://", host: "emby.example.net/media", port: "8920" }
 * e.g. "192.168.1.8:8096" -> { host: "192.168.1.8", port: "8096" }
 */
export function parseServerAddressInput(raw: string): ParsedServerInput {
  const trimmed = raw.trim();
  if (!trimmed) return { host: "" };

  let protocol: ServerProtocol | undefined;
  let rest = trimmed;
  if (/^https:\/\//i.test(rest)) {
    protocol = "https://";
    rest = rest.replace(/^https:\/\//i, "");
  } else if (/^http:\/\//i.test(rest)) {
    protocol = "http://";
    rest = rest.replace(/^http:\/\//i, "");
  }

  // Only split port when the input looks like a full URL or host:port paste
  const parsed = URL.parse(`${protocol ?? "http://"}${rest}`);
  if (parsed && parsed.hostname && (protocol || parsed.port)) {
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    const hostWithPath = cleanPath ? `${parsed.hostname}${cleanPath}` : parsed.hostname;
    return {
      protocol,
      host: hostWithPath,
      port: parsed.port || undefined,
    };
  }

  return { protocol, host: rest };
}

export function composeServerUrl(
  protocol: ServerProtocol,
  rawHost: string,
  rawPort: string,
): string {
  const hostTrimmed = rawHost.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!hostTrimmed) {
    throw new Error(t("emby.addressRequired"));
  }
  const portTrimmed = rawPort.trim().replace(/^:/, "");
  if (portTrimmed && !/^\d{1,5}$/.test(portTrimmed)) {
    throw new Error(t("emby.invalidPort"));
  }

  const slashIdx = hostTrimmed.indexOf("/");
  const hostnameOnly = slashIdx >= 0 ? hostTrimmed.slice(0, slashIdx) : hostTrimmed;
  const pathSuffix = slashIdx >= 0 ? hostTrimmed.slice(slashIdx) : "";

  const isDefaultPort =
    (protocol === "http://" && portTrimmed === "80") ||
    (protocol === "https://" && portTrimmed === "443");
  const hasInlinePort = /:\d+$/.test(hostnameOnly);
  const hostWithPort =
    portTrimmed && !isDefaultPort && !hasInlinePort
      ? `${hostnameOnly}:${portTrimmed}`
      : hostnameOnly;

  return normalizeServerUrl(`${protocol}${hostWithPort}${pathSuffix}`);
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(t("emby.addressRequired"));
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed || !parsed.hostname) {
    throw new Error(t("emby.invalidAddress"));
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

export function buildEmbyAuthHeader(
  deviceId: string,
  deviceName: string,
  token?: string,
): string {
  const safeDeviceId = deviceId.trim() || "nexus-device";
  const safeDeviceName = deviceName.trim().replace(/"/g, "") || "Nexus";
  const parts = [
    `Client="${CLIENT_NAME}"`,
    `Device="${safeDeviceName}"`,
    `DeviceId="${safeDeviceId}"`,
    `Version="${CLIENT_VERSION}"`,
  ];
  if (token && token.trim()) {
    parts.push(`Token="${token.trim()}"`);
  }
  return `MediaBrowser ${parts.join(", ")}`;
}

export function parseDiscoveredServers(rawJson: string): DiscoveredEmbyServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const seen = new Set<string>();
  const servers: DiscoveredEmbyServer[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.Id === "string" ? obj.Id.trim() : "";
    const name = typeof obj.Name === "string" ? obj.Name.trim() : "";
    const address = typeof obj.Address === "string" ? obj.Address.trim() : "";
    if (!id || !address || seen.has(id)) continue;
    seen.add(id);
    servers.push({
      id,
      name: name || address,
      address: address.replace(/\/+$/, ""),
    });
  }
  return servers;
}

export async function pingEmbyServer(
  rawUrl: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyPingResult> {
  const baseUrl = normalizeServerUrl(rawUrl);
  const start = Date.now();
  const res = await fetcher(`${baseUrl}/emby/System/Info/Public`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(t("emby.connectFailed", { status: res.status }));
  }
  const info = (await res.json()) as EmbyPublicSystemInfo;
  if (!info || typeof info.Id !== "string" || !info.Id) {
    throw new Error(t("emby.notEmbyServer"));
  }
  return {
    info,
    latencyMs: Math.max(1, Date.now() - start),
  };
}

export async function authenticateByName(
  rawUrl: string,
  username: string,
  password: string,
  deviceId: string,
  deviceName: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyAuthResponse> {
  const baseUrl = normalizeServerUrl(rawUrl);
  const cleanUser = username.trim();
  if (!cleanUser) {
    throw new Error(t("emby.usernameRequired"));
  }

  const res = await fetcher(`${baseUrl}/emby/Users/AuthenticateByName`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Emby-Authorization": buildEmbyAuthHeader(deviceId, deviceName),
    },
    body: JSON.stringify({
      Username: cleanUser,
      Pw: password,
    }),
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error(t("emby.badCredentials"));
  }
  if (!res.ok) {
    throw new Error(t("emby.loginFailed", { status: res.status }));
  }
  const data = (await res.json()) as EmbyAuthResponse;
  if (!data?.AccessToken || !data?.User?.Id) {
    throw new Error(t("emby.invalidAuth"));
  }
  return data;
}

export async function fetchUserViews(
  rawUrl: string,
  userId: string,
  token: string,
  deviceId: string,
  deviceName: string,
  fetcher: FetchLike = fetch,
): Promise<EmbyLibraryView[]> {
  const baseUrl = normalizeServerUrl(rawUrl);
  const res = await fetcher(`${baseUrl}/emby/Users/${encodeURIComponent(userId)}/Views`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-Emby-Authorization": buildEmbyAuthHeader(deviceId, deviceName, token),
      "X-Emby-Token": token,
    },
  });
  if (res.status === 401) {
    throw new Error(t("emby.sessionExpired"));
  }
  if (!res.ok) {
    throw new Error(t("emby.viewsFailed", { status: res.status }));
  }
  const payload = (await res.json()) as { Items?: EmbyLibraryView[] };
  return Array.isArray(payload?.Items) ? payload.Items : [];
}
