import { activeServer } from "../lib/config";
import { openCatalogForSource } from "../lib/emby/sourceSession";

export function currentCatalog() {
  const server = activeServer();
  if (!server) return null;
  return openCatalogForSource({ sourceId: server.id, userId: server.userId });
}
