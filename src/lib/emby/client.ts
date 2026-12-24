import type {
  DiscoveredEmbyServer,
  EmbyAuthResponse,
  EmbyLibraryView,
  EmbyPingResult,
  EmbyPublicSystemInfo,
} from "./types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const CLIENT_NAME = "Nexus";
const CLIENT_VERSION = "1.0.0";

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("请输入 Emby 服务器地址");
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed || !parsed.hostname) {
    throw new Error("服务器地址格式无效");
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
    throw new Error(`无法连接服务器（HTTP ${res.status}）`);
  }
  const info = (await res.json()) as EmbyPublicSystemInfo;
  if (!info || typeof info.Id !== "string" || !info.Id) {
    throw new Error("目标地址不是有效的 Emby 服务器");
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
    throw new Error("请输入用户名");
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
    throw new Error("用户名或密码不正确");
  }
  if (!res.ok) {
    throw new Error(`登录失败（HTTP ${res.status}）`);
  }

  const data = (await res.json()) as EmbyAuthResponse;
  if (!data?.AccessToken || !data?.User?.Id) {
    throw new Error("服务器返回了无效的登录凭证");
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
    throw new Error("登录状态已过期，请重新连接服务器");
  }
  if (!res.ok) {
    throw new Error(`获取媒体库列表失败（HTTP ${res.status}）`);
  }
  const payload = (await res.json()) as { Items?: EmbyLibraryView[] };
  return Array.isArray(payload?.Items) ? payload.Items : [];
}
