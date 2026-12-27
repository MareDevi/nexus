import { t } from "nsh/i18n";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import type { EmbyServerConfig } from "./types";

function encodePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, ch => "_" + ch.charCodeAt(0).toString(16) + "_");
}

export function snapshotKey(server: EmbyServerConfig, ...parts: string[]): string {
  return ["v2", "emby", server.id, server.userId, ...parts].map(encodePart).join("-");
}

export function invalidateSnapshots(server: EmbyServerConfig, allUsers = false): void {
  const prefix = allUsers ? `v2-emby-${encodePart(server.id)}-` : snapshotKey(server) + "-";
  if (!CacheStore.removeSnapshots(prefix)) toast(t("emby.clearSnapshotFailed"));
}
