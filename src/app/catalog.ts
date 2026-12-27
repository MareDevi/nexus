import { activeServer, deviceIdSignal, deviceNameSignal } from "../lib/config";
import { serverToken } from "../lib/emby/store";
import { resolveServerKind } from "../lib/emby/types";
import { sources } from "../sources";

export function currentCatalog() {
  const server = activeServer();
  if (!server) return null;
  const token = serverToken(server);
  if (!token) return null;
  const kind = resolveServerKind(server);
  return sources[kind].openCatalog({
    kind,
    url: server.url,
    userId: server.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  });
}
