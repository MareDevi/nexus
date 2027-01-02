import type { EmbyServerConfig } from "../../lib/emby/types";
import { registerSourceDeletedHandler } from "../../lib/emby/store";
import { changeTrackerSource, clearTrackerSourceData } from "../../lib/trackers/store";
import { purgeVersionSelectionsForAccount } from "../detail/versionPreferences";
import { evictMusicSourceCache, stopMusicSession } from "../music/store";
import { clearDanmakuSourceData } from "../player/danmaku/store";
import { stopPlaybackSession } from "../player/store";

export interface SourceDeletionCleanupHooks {
  onActiveRemoved?: () => void;
}

export function cleanupDeletedSource(
  server: Pick<EmbyServerConfig, "id" | "userId">,
  wasActive: boolean,
  hooks: SourceDeletionCleanupHooks = {},
): void {
  purgeVersionSelectionsForAccount(server.id, server.userId);
  clearDanmakuSourceData(server.id);
  clearTrackerSourceData(server.id);
  evictMusicSourceCache(server.id);
  if (!wasActive) return;
  changeTrackerSource(null);
  void stopPlaybackSession();
  void stopMusicSession();
  hooks.onActiveRemoved?.();
}

export function installDeletedSourceCleanup(hooks: SourceDeletionCleanupHooks = {}): void {
  registerSourceDeletedHandler(({ server, wasActive }) => {
    cleanupDeletedSource(server, wasActive, hooks);
  });
}
