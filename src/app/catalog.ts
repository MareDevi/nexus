import { activeServer, deviceIdSignal, deviceNameSignal } from "../lib/config";
import { serverToken } from "../lib/emby/store";
import { sources } from "../sources";

export function currentCatalog() {
  const server = activeServer();
  if (!server) return null;
  const token = serverToken(server);
  if (!token) return null;
  return sources.emby.openCatalog({
    url: server.url,
    userId: server.userId,
    token,
    deviceId: deviceIdSignal(),
    deviceName: deviceNameSignal(),
  });
}
