import { appInfo } from "nsh";
import { t } from "nsh/i18n";
import type { MediaServerKind } from "./types";

const CLIENT_NAME = "Nexus";
const FALLBACK_CLIENT_VERSION = "1.0.0";

function resolveClientVersion(): string {
  const version = appInfo().version?.trim().replace(/"/g, "");
  return version || FALLBACK_CLIENT_VERSION;
}

export function buildMediaBrowserAuthValue(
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
    `Version="${resolveClientVersion()}"`,
  ];
  if (token && token.trim()) {
    parts.push(`Token="${token.trim()}"`);
  }
  return `MediaBrowser ${parts.join(", ")}`;
}

export interface MediaBrowserFlavor {
  readonly kind: MediaServerKind;
  readonly pathPrefix: string;
  readonly supportsHideFromResume: boolean;
  readonly supportsMediaSegments: boolean;
  readonly supportsNativeLyrics: boolean;
  buildAuthHeaders(deviceId: string, deviceName: string, token?: string): Record<string, string>;
  verifyProductName(productName?: string): void;
  buildDirectPlayUrl(
    baseUrl: string,
    params: {
      itemId: string;
      mediaSourceId: string;
      deviceId: string;
      token: string;
      playSessionId?: string;
    },
  ): string;
  buildAudioDirectPlayUrl(
    baseUrl: string,
    params: {
      itemId: string;
      mediaSourceId?: string;
      deviceId: string;
      token: string;
      playSessionId?: string;
    },
  ): string;
  buildExternalSubtitleUrl(
    baseUrl: string,
    params: {
      itemId: string;
      mediaSourceId: string;
      streamIndex: number;
      codec?: string;
      deliveryUrl?: string;
      token: string;
    },
  ): string;
}

function resolveDeliveryUrl(baseUrl: string, deliveryUrl: string, token: string): string {
  const parsedBase = URL.parse(baseUrl);
  let resolved: string;
  if (/^https?:\/\//i.test(deliveryUrl)) {
    resolved = deliveryUrl;
  } else if (deliveryUrl.startsWith("//")) {
    const scheme = parsedBase?.protocol ?? "https:";
    resolved = `${scheme}${deliveryUrl}`;
  } else {
    const normalizedPath = deliveryUrl.startsWith("/") ? deliveryUrl : `/${deliveryUrl}`;
    const basePath = parsedBase?.pathname.replace(/\/+$/, "") ?? "";
    if (
      parsedBase &&
      basePath &&
      (normalizedPath === basePath || normalizedPath.startsWith(`${basePath}/`))
    ) {
      resolved = `${parsedBase.origin}${normalizedPath}`;
    } else {
      resolved = `${baseUrl}${normalizedPath}`;
    }
  }
  const parsedResolved = URL.parse(resolved);
  if (
    parsedResolved &&
    parsedBase &&
    parsedResolved.origin === parsedBase.origin &&
    !parsedResolved.searchParams.has("api_key")
  ) {
    parsedResolved.searchParams.set("api_key", token);
    return parsedResolved.toString();
  }
  return resolved;
}

function sanitizeSubExt(codec?: string): string {
  return (codec ?? "srt").toLowerCase().replace(/[^a-z0-9]/g, "") || "srt";
}

const EMBY_FLAVOR: MediaBrowserFlavor = {
  kind: "emby",
  pathPrefix: "/emby",
  supportsHideFromResume: true,
  supportsMediaSegments: false,
  supportsNativeLyrics: false,
  buildAuthHeaders(deviceId, deviceName, token) {
    const headers: Record<string, string> = {
      "X-Emby-Authorization": buildMediaBrowserAuthValue(deviceId, deviceName, token),
    };
    if (token && token.trim()) {
      headers["X-Emby-Token"] = token.trim();
    }
    return headers;
  },
  verifyProductName(productName) {
    if (productName && /jellyfin/i.test(productName)) {
      throw new Error(t("source.wrongServerType", { actual: "Jellyfin" }));
    }
  },
  buildDirectPlayUrl(baseUrl, { itemId, mediaSourceId, deviceId, token, playSessionId }) {
    const params = new URLSearchParams({
      Static: "true",
      MediaSourceId: mediaSourceId,
      DeviceId: deviceId,
      api_key: token,
    });
    if (playSessionId) {
      params.set("PlaySessionId", playSessionId);
    }
    return `${baseUrl}/emby/Videos/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  },
  buildAudioDirectPlayUrl(baseUrl, { itemId, mediaSourceId, deviceId, token, playSessionId }) {
    const params = new URLSearchParams({
      Static: "true",
      DeviceId: deviceId,
      api_key: token,
    });
    if (mediaSourceId) {
      params.set("MediaSourceId", mediaSourceId);
    }
    if (playSessionId) {
      params.set("PlaySessionId", playSessionId);
    }
    return `${baseUrl}/emby/Audio/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  },
  buildExternalSubtitleUrl(baseUrl, { itemId, mediaSourceId, streamIndex, codec, token }) {
    const ext = sanitizeSubExt(codec);
    const params = new URLSearchParams({ api_key: token });
    return `${baseUrl}/emby/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${streamIndex}/Stream.${ext}?${params.toString()}`;
  },
};

const JELLYFIN_FLAVOR: MediaBrowserFlavor = {
  kind: "jellyfin",
  pathPrefix: "",
  supportsHideFromResume: false,
  supportsMediaSegments: true,
  supportsNativeLyrics: true,
  buildAuthHeaders(deviceId, deviceName, token) {
    return {
      Authorization: buildMediaBrowserAuthValue(deviceId, deviceName, token),
    };
  },
  verifyProductName(productName) {
    if (productName && /emby/i.test(productName)) {
      throw new Error(t("source.wrongServerType", { actual: "Emby" }));
    }
  },
  buildDirectPlayUrl(baseUrl, { itemId, mediaSourceId, deviceId, token, playSessionId }) {
    const params = new URLSearchParams({
      static: "true",
      mediaSourceId,
      deviceId,
      api_key: token,
    });
    if (playSessionId) {
      params.set("playSessionId", playSessionId);
    }
    return `${baseUrl}/Videos/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  },
  buildAudioDirectPlayUrl(baseUrl, { itemId, mediaSourceId, deviceId, token, playSessionId }) {
    const params = new URLSearchParams({
      static: "true",
      deviceId,
      api_key: token,
    });
    if (mediaSourceId) {
      params.set("mediaSourceId", mediaSourceId);
    }
    if (playSessionId) {
      params.set("playSessionId", playSessionId);
    }
    return `${baseUrl}/Audio/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  },
  buildExternalSubtitleUrl(baseUrl, { itemId, mediaSourceId, streamIndex, codec, deliveryUrl, token }) {
    const cleanDelivery = deliveryUrl?.trim();
    if (cleanDelivery) {
      return resolveDeliveryUrl(baseUrl, cleanDelivery, token);
    }
    const ext = sanitizeSubExt(codec);
    const params = new URLSearchParams({ api_key: token });
    return `${baseUrl}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${streamIndex}/0/Stream.${ext}?${params.toString()}`;
  },
};

export function getMediaBrowserFlavor(kind: MediaServerKind = "emby"): MediaBrowserFlavor {
  return kind === "jellyfin" ? JELLYFIN_FLAVOR : EMBY_FLAVOR;
}
