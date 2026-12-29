import { signal } from "nsh";
import { StateStore } from "nexus-native";
import { sourceItemKey, type SourceItemRef } from "../../sources/catalog";
import { isWeakMergeKey } from "../search/aggregate";
import type {
  LastPlayedVersionSelection,
  PinnedVersionSelection,
} from "./versionDecision";

export type { LastPlayedVersionSelection, PinnedVersionSelection };

export const VERSION_SELECTIONS_SETTING_KEY = "playback.version_selections";

export interface VersionSelectionsSnapshot {
  pinnedWorkVersions: Record<string, PinnedVersionSelection>;
  lastPlayedItemVersions: Record<string, LastPlayedVersionSelection>;
}

/**
 * Strictly separated persistence maps:
 * 1. pinnedWorkVersions: keyed ONLY by strong workMergeKey (weak keys refused).
 * 2. lastPlayedItemVersions: keyed by sourceItemKey({ sourceId, userId, itemId }).
 */
export const pinnedWorkVersions = signal<Record<string, PinnedVersionSelection>>({});
export const lastPlayedItemVersions = signal<Record<string, LastPlayedVersionSelection>>({});

function persistVersionSelectionsNow(): boolean {
  return StateStore.setSetting(
    "global",
    VERSION_SELECTIONS_SETTING_KEY,
    JSON.stringify(snapshotVersionSelections()),
  );
}

function isValidPinnedSelection(raw: unknown): raw is PinnedVersionSelection {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.sourceId === "string" &&
    obj.sourceId.length > 0 &&
    typeof obj.userId === "string" &&
    obj.userId.length > 0 &&
    (obj.serverKind === "emby" || obj.serverKind === "jellyfin") &&
    typeof obj.itemId === "string" &&
    obj.itemId.length > 0 &&
    typeof obj.mediaSourceId === "string" &&
    obj.mediaSourceId.length > 0 &&
    typeof obj.updatedAt === "number" &&
    Number.isFinite(obj.updatedAt)
  );
}

function isValidLastPlayedSelection(raw: unknown): raw is LastPlayedVersionSelection {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.sourceId === "string" &&
    obj.sourceId.length > 0 &&
    typeof obj.userId === "string" &&
    obj.userId.length > 0 &&
    typeof obj.itemId === "string" &&
    obj.itemId.length > 0 &&
    typeof obj.mediaSourceId === "string" &&
    obj.mediaSourceId.length > 0 &&
    typeof obj.updatedAt === "number" &&
    Number.isFinite(obj.updatedAt)
  );
}

export function getPinnedWorkVersion(workMergeKey: string): PinnedVersionSelection | null {
  if (!workMergeKey || isWeakMergeKey(workMergeKey)) return null;
  return pinnedWorkVersions()[workMergeKey] ?? null;
}

/**
 * Persists a pinned version for a work keyed by a strong workMergeKey.
 * Refuses weak keys (title-only or missing episode numbers) and returns false.
 */
export function setPinnedWorkVersion(
  workMergeKey: string,
  selection: Omit<PinnedVersionSelection, "updatedAt"> & { updatedAt?: number },
): boolean {
  const key = workMergeKey.trim();
  if (!key || isWeakMergeKey(key)) return false;
  const entry: PinnedVersionSelection = {
    sourceId: selection.sourceId,
    userId: selection.userId,
    serverKind: selection.serverKind,
    itemId: selection.itemId,
    mediaSourceId: selection.mediaSourceId,
    ...(typeof selection.seriesPinned === "boolean"
      ? { seriesPinned: selection.seriesPinned }
      : {}),
    updatedAt: selection.updatedAt ?? Date.now(),
  };
  if (!isValidPinnedSelection(entry)) return false;

  const prev = pinnedWorkVersions();
  pinnedWorkVersions.set({ ...prev, [key]: entry });
  if (!persistVersionSelectionsNow()) {
    pinnedWorkVersions.set(prev);
    return false;
  }
  return true;
}

export function clearPinnedWorkVersion(workMergeKey: string): boolean {
  const prev = pinnedWorkVersions();
  if (!(workMergeKey in prev)) return true;
  const next = { ...prev };
  delete next[workMergeKey];
  pinnedWorkVersions.set(next);
  if (!persistVersionSelectionsNow()) {
    pinnedWorkVersions.set(prev);
    return false;
  }
  return true;
}

export function getLastPlayedItemVersion(
  ref: Pick<SourceItemRef, "sourceId" | "userId" | "itemId">,
): LastPlayedVersionSelection | null {
  return lastPlayedItemVersions()[sourceItemKey(ref)] ?? null;
}

/**
 * Records the actual version launched for a specific item.
 * Never mutates pinnedWorkVersions or global playbackVersionMode.
 */
export function recordLastPlayedItemVersion(
  selection: Omit<LastPlayedVersionSelection, "updatedAt"> & { updatedAt?: number },
): boolean {
  const entry: LastPlayedVersionSelection = {
    sourceId: selection.sourceId,
    userId: selection.userId,
    itemId: selection.itemId,
    mediaSourceId: selection.mediaSourceId,
    ...(typeof selection.audioIndex === "number" && Number.isFinite(selection.audioIndex)
      ? { audioIndex: selection.audioIndex }
      : {}),
    ...(selection.subtitleIndex === "off" ||
    (typeof selection.subtitleIndex === "number" && Number.isFinite(selection.subtitleIndex))
      ? { subtitleIndex: selection.subtitleIndex }
      : {}),
    updatedAt: selection.updatedAt ?? Date.now(),
  };
  if (!isValidLastPlayedSelection(entry)) return false;

  const key = sourceItemKey({
    sourceId: entry.sourceId,
    userId: entry.userId,
    itemId: entry.itemId,
  });
  const prev = lastPlayedItemVersions();
  lastPlayedItemVersions.set({ ...prev, [key]: entry });
  if (!persistVersionSelectionsNow()) {
    lastPlayedItemVersions.set(prev);
    return false;
  }
  return true;
}

/**
 * Cascading cleanup on account removal/logout: removes all pinned and last-played
 * entries pointing to (sourceId, userId) while leaving other accounts untouched.
 */
export function purgeVersionSelectionsForAccount(
  sourceId: string,
  userId: string,
): { removedPinned: number; removedLastPlayed: number } {
  const prevPinned = pinnedWorkVersions();
  const nextPinned: Record<string, PinnedVersionSelection> = {};
  let removedPinned = 0;
  for (const [k, v] of Object.entries(prevPinned)) {
    if (v.sourceId === sourceId && v.userId === userId) {
      removedPinned++;
    } else {
      nextPinned[k] = v;
    }
  }

  const prevLastPlayed = lastPlayedItemVersions();
  const nextLastPlayed: Record<string, LastPlayedVersionSelection> = {};
  let removedLastPlayed = 0;
  for (const [k, v] of Object.entries(prevLastPlayed)) {
    if (v.sourceId === sourceId && v.userId === userId) {
      removedLastPlayed++;
    } else {
      nextLastPlayed[k] = v;
    }
  }

  if (removedPinned > 0 || removedLastPlayed > 0) {
    pinnedWorkVersions.set(nextPinned);
    lastPlayedItemVersions.set(nextLastPlayed);
    persistVersionSelectionsNow();
  }

  return { removedPinned, removedLastPlayed };
}

export function snapshotVersionSelections(): VersionSelectionsSnapshot {
  return {
    pinnedWorkVersions: { ...pinnedWorkVersions() },
    lastPlayedItemVersions: { ...lastPlayedItemVersions() },
  };
}

export function hydrateVersionSelections(
  raw?: Partial<VersionSelectionsSnapshot> | null,
): void {
  if (!raw || typeof raw !== "object") {
    pinnedWorkVersions.set({});
    lastPlayedItemVersions.set({});
    return;
  }

  const nextPinned: Record<string, PinnedVersionSelection> = {};
  if (raw.pinnedWorkVersions && typeof raw.pinnedWorkVersions === "object") {
    for (const [key, value] of Object.entries(raw.pinnedWorkVersions)) {
      if (!key || isWeakMergeKey(key)) continue;
      if (isValidPinnedSelection(value)) {
        nextPinned[key] = value;
      }
    }
  }

  const nextLastPlayed: Record<string, LastPlayedVersionSelection> = {};
  if (raw.lastPlayedItemVersions && typeof raw.lastPlayedItemVersions === "object") {
    for (const [key, value] of Object.entries(raw.lastPlayedItemVersions)) {
      if (!key) continue;
      if (isValidLastPlayedSelection(value)) {
        nextLastPlayed[key] = value;
      }
    }
  }

  pinnedWorkVersions.set(nextPinned);
  lastPlayedItemVersions.set(nextLastPlayed);
}

export function resetVersionSelections(): void {
  pinnedWorkVersions.set({});
  lastPlayedItemVersions.set({});
  persistVersionSelectionsNow();
}
