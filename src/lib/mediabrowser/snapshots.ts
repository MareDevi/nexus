import { t } from "nsh/i18n";
import { CacheStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { resolveServerKind, type MediaServerConfig } from "./types";

function encodePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, ch => "_" + ch.charCodeAt(0).toString(16) + "_");
}

export function snapshotKey(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  ...parts: string[]
): string {
  const kind = resolveServerKind(server);
  return ["v2", kind, server.id, server.userId, ...parts].map(encodePart).join("-");
}

export function invalidateSnapshots(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  allUsers = false,
): void {
  const kind = resolveServerKind(server);
  const prefix = allUsers ? `v2-${encodePart(kind)}-${encodePart(server.id)}-` : snapshotKey(server) + "-";
  if (!CacheStore.removeSnapshots(prefix)) toast(t("emby.clearSnapshotFailed"));
}
