import { signal } from "nsh";
import { CacheStore, StateStore } from "nexus-native";
import { snapshotKey } from "../../lib/emby/snapshots";
import { isSourceSessionAlive } from "../../lib/emby/sourceSession";
import type { MediaServerConfig, MediaServerKind } from "../../lib/mediabrowser/types";
import { sourceItemKey } from "../../sources/catalog";
import { parseJsonSafe } from "./cache";
import {
  classifyWork,
  dedupeCategories,
  isSmartCategory,
  type ClassificationResult,
  type SmartCategory,
} from "./classification";

export const CATALOG_INDEX_SCHEMA_VERSION = 1;
export const DEFAULT_SHARD_CHUNK_SIZE = 256;
export const CLASSIFICATION_OVERRIDES_SETTING_KEY = "library.classification_overrides";

export interface IndexCacheAdapter {
  readCache(key: string): string;
  writeCache(key: string, json: string): boolean;
}

export interface IndexedWorkEntry {
  id: string;
  sourceId: string;
  sourceName: string;
  serverKind: MediaServerKind;
  userId: string;
  libraryId: string;
  libraryName?: string;
  kind: "movie" | "series" | "episode" | "other";
  title: string;
  year?: number;
  rating?: number;
  dateCreated?: string;
  genres?: string[];
  tags?: string[];
  productionLocations?: string[];
  providerIds?: Record<string, string>;
  updatedAt: number;
}

export interface LibraryIndexManifest {
  schemaVersion: number;
  sourceId: string;
  userId: string;
  libraryId: string;
  libraryName?: string;
  batchId: string;
  bucketCount: number;
  totalItems: number;
  updatedAt: number;
  complete: boolean;
}

export interface LibraryIndexShard {
  schemaVersion: number;
  batchId: string;
  bucket: number;
  items: IndexedWorkEntry[];
}

export interface ClassificationOverridesSnapshot {
  manual: Record<string, SmartCategory[]>;
  libraryMappings: Record<string, SmartCategory[]>;
}

export const manualCategoryOverrides = signal<Record<string, SmartCategory[]>>({});
export const libraryCategoryMappings = signal<Record<string, SmartCategory[]>>({});

function sanitizeCategoryMap(raw: unknown): Record<string, SmartCategory[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SmartCategory[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(value)) continue;
    const valid = dedupeCategories(value.filter(isSmartCategory));
    if (valid.length > 0) {
      out[key] = valid;
    }
  }
  return out;
}

export function snapshotClassificationOverrides(): ClassificationOverridesSnapshot {
  return {
    manual: { ...manualCategoryOverrides() },
    libraryMappings: { ...libraryCategoryMappings() },
  };
}

export function hydrateClassificationOverrides(
  raw?: Partial<ClassificationOverridesSnapshot> | null,
): void {
  if (!raw || typeof raw !== "object") {
    manualCategoryOverrides.set({});
    libraryCategoryMappings.set({});
    return;
  }
  manualCategoryOverrides.set(sanitizeCategoryMap(raw.manual));
  libraryCategoryMappings.set(sanitizeCategoryMap(raw.libraryMappings));
}

function persistClassificationOverrides(): boolean {
  return StateStore.setSetting(
    "global",
    CLASSIFICATION_OVERRIDES_SETTING_KEY,
    JSON.stringify(snapshotClassificationOverrides()),
  );
}

export function libraryMappingKey(sourceId: string, libraryId: string): string {
  return `${sourceId}:${libraryId}`;
}

export function setManualWorkCategories(
  workKey: string,
  categories: readonly SmartCategory[],
): boolean {
  const cleanKey = workKey.trim();
  if (!cleanKey) return false;
  const cleaned = dedupeCategories(categories);
  const prev = manualCategoryOverrides();
  const next = { ...prev };
  if (cleaned.length === 0) {
    delete next[cleanKey];
  } else {
    next[cleanKey] = cleaned;
  }
  manualCategoryOverrides.set(next);
  if (!persistClassificationOverrides()) {
    manualCategoryOverrides.set(prev);
    return false;
  }
  return true;
}

export function clearManualWorkCategories(workKey: string): boolean {
  const cleanKey = workKey.trim();
  if (!cleanKey) return false;
  const prev = manualCategoryOverrides();
  if (!(cleanKey in prev)) return true;
  const next = { ...prev };
  delete next[cleanKey];
  manualCategoryOverrides.set(next);
  if (!persistClassificationOverrides()) {
    manualCategoryOverrides.set(prev);
    return false;
  }
  return true;
}

export function setLibraryCategoryMapping(
  sourceId: string,
  libraryId: string,
  categories: readonly SmartCategory[],
): boolean {
  const key = libraryMappingKey(sourceId, libraryId);
  const cleaned = dedupeCategories(categories);
  const prev = libraryCategoryMappings();
  const next = { ...prev };
  if (cleaned.length === 0) {
    delete next[key];
  } else {
    next[key] = cleaned;
  }
  libraryCategoryMappings.set(next);
  if (!persistClassificationOverrides()) {
    libraryCategoryMappings.set(prev);
    return false;
  }
  return true;
}

export function computeBucketCount(
  itemCount: number,
  chunkSize = DEFAULT_SHARD_CHUNK_SIZE,
): number {
  const safeChunk = Math.max(1, Math.floor(chunkSize));
  return Math.max(1, Math.ceil(Math.max(0, itemCount) / safeChunk));
}

export function assignShardBucket(itemId: string, bucketCount: number): number {
  const safeBuckets = Math.max(1, Math.floor(bucketCount));
  let hash = 0x811c9dc5;
  for (let i = 0; i < itemId.length; i++) {
    hash ^= itemId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % safeBuckets;
}

export function indexManifestKey(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  libraryId: string,
): string {
  return snapshotKey(server, "catalog-index", libraryId, "manifest");
}

export function indexShardKey(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  libraryId: string,
  batchId: string,
  bucket: number,
): string {
  return snapshotKey(server, "catalog-index", libraryId, "shard", batchId, String(bucket));
}

let batchCounter = 0;

function nextBatchId(now: number): string {
  batchCounter += 1;
  return `${now}-${batchCounter}`;
}

export interface WriteLibraryIndexOptions {
  libraryName?: string;
  complete?: boolean;
  batchId?: string;
  chunkSize?: number;
  schemaVersion?: number;
  accountGeneration?: number;
  isAlive?: () => boolean;
  cache?: IndexCacheAdapter;
  now?: number;
}

export type WriteLibraryIndexResult =
  | { ok: true; manifest: LibraryIndexManifest }
  | { ok: false; reason: "session-dead" | "shard-write-failed" | "manifest-write-failed" };

export function writeLibraryIndexShards(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  libraryId: string,
  items: readonly IndexedWorkEntry[],
  options?: WriteLibraryIndexOptions,
): WriteLibraryIndexResult {
  const cache = options?.cache ?? CacheStore;
  const now = options?.now ?? Date.now();
  const schemaVersion = options?.schemaVersion ?? CATALOG_INDEX_SCHEMA_VERSION;
  const checkAlive = (): boolean => {
    if (options?.isAlive) return options.isAlive();
    if (options?.accountGeneration !== undefined) {
      return isSourceSessionAlive(
        { sourceId: server.id, userId: server.userId },
        options.accountGeneration,
      );
    }
    return true;
  };

  if (!checkAlive()) {
    return { ok: false, reason: "session-dead" };
  }

  const bucketCount = computeBucketCount(items.length, options?.chunkSize);
  const batchId = options?.batchId ?? nextBatchId(now);
  const buckets = new Map<number, IndexedWorkEntry[]>();
  for (let b = 0; b < bucketCount; b++) {
    buckets.set(b, []);
  }
  for (const item of items) {
    const bucket = assignShardBucket(item.id, bucketCount);
    buckets.get(bucket)!.push(item);
  }

  for (let bucket = 0; bucket < bucketCount; bucket++) {
    if (!checkAlive()) {
      return { ok: false, reason: "session-dead" };
    }
    const shard: LibraryIndexShard = {
      schemaVersion,
      batchId,
      bucket,
      items: buckets.get(bucket) ?? [],
    };
    const key = indexShardKey(server, libraryId, batchId, bucket);
    let wrote = false;
    try {
      wrote = cache.writeCache(key, JSON.stringify(shard));
    } catch {
      wrote = false;
    }
    if (!wrote) {
      return { ok: false, reason: "shard-write-failed" };
    }
  }

  if (!checkAlive()) {
    return { ok: false, reason: "session-dead" };
  }

  const manifest: LibraryIndexManifest = {
    schemaVersion,
    sourceId: server.id,
    userId: server.userId,
    libraryId,
    libraryName: options?.libraryName,
    batchId,
    bucketCount,
    totalItems: items.length,
    updatedAt: now,
    complete: options?.complete ?? true,
  };

  const manifestKey = indexManifestKey(server, libraryId);
  let manifestWrote = false;
  try {
    manifestWrote = cache.writeCache(manifestKey, JSON.stringify(manifest));
  } catch {
    manifestWrote = false;
  }
  if (!manifestWrote) {
    return { ok: false, reason: "manifest-write-failed" };
  }

  return { ok: true, manifest };
}

export interface ReadLibraryIndexOptions {
  schemaVersion?: number;
  cache?: IndexCacheAdapter;
}

export function readLibraryIndex(
  server: Pick<MediaServerConfig, "id" | "userId" | "kind">,
  libraryId: string,
  options?: ReadLibraryIndexOptions,
): { manifest: LibraryIndexManifest; items: IndexedWorkEntry[] } | null {
  const cache = options?.cache ?? CacheStore;
  const expectedVersion = options?.schemaVersion ?? CATALOG_INDEX_SCHEMA_VERSION;
  const manifest = parseJsonSafe<LibraryIndexManifest>(
    cache.readCache(indexManifestKey(server, libraryId)),
  );
  if (
    !manifest ||
    manifest.schemaVersion !== expectedVersion ||
    manifest.sourceId !== server.id ||
    manifest.userId !== server.userId ||
    manifest.libraryId !== libraryId ||
    !manifest.batchId ||
    !Number.isInteger(manifest.bucketCount) ||
    manifest.bucketCount < 1
  ) {
    return null;
  }

  const items: IndexedWorkEntry[] = [];
  for (let bucket = 0; bucket < manifest.bucketCount; bucket++) {
    const shard = parseJsonSafe<LibraryIndexShard>(
      cache.readCache(indexShardKey(server, libraryId, manifest.batchId, bucket)),
    );
    if (
      !shard ||
      shard.schemaVersion !== expectedVersion ||
      shard.batchId !== manifest.batchId ||
      shard.bucket !== bucket ||
      !Array.isArray(shard.items)
    ) {
      return null;
    }
    items.push(...shard.items);
  }

  return { manifest, items };
}

export function reconcileLibraryIndex(
  existing: readonly IndexedWorkEntry[],
  incoming: readonly IndexedWorkEntry[],
  options: { complete: boolean },
): IndexedWorkEntry[] {
  if (options.complete) {
    const seen = new Set<string>();
    const out: IndexedWorkEntry[] = [];
    for (const item of incoming) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  const merged = new Map<string, IndexedWorkEntry>();
  for (const item of existing) {
    merged.set(item.id, item);
  }
  for (const item of incoming) {
    merged.set(item.id, item);
  }
  return [...merged.values()];
}

export interface IndexedServerQueryTarget
  extends Pick<MediaServerConfig, "id" | "userId" | "kind"> {
  libraryIds: readonly string[];
}

export interface QueryIndexedWorksOptions {
  category?: SmartCategory;
  schemaVersion?: number;
  cache?: IndexCacheAdapter;
}

export interface IndexedWorkQueryMatch {
  entry: IndexedWorkEntry;
  classification: ClassificationResult;
}

export function queryIndexedWorks(
  servers: readonly IndexedServerQueryTarget[],
  hiddenLibrariesBySource: Record<string, readonly string[] | ReadonlySet<string>>,
  options?: QueryIndexedWorksOptions,
): IndexedWorkQueryMatch[] {
  const manualMap = manualCategoryOverrides();
  const libraryMap = libraryCategoryMappings();
  const matches: IndexedWorkQueryMatch[] = [];

  for (const server of servers) {
    const rawHidden = hiddenLibrariesBySource[server.id];
    const hiddenSet =
      rawHidden instanceof Set ? rawHidden : new Set(rawHidden ?? []);

    for (const libraryId of server.libraryIds) {
      if (hiddenSet.has(libraryId)) continue;
      const loaded = readLibraryIndex(server, libraryId, {
        schemaVersion: options?.schemaVersion,
        cache: options?.cache,
      });
      if (!loaded) continue;

      const mappedCategories = libraryMap[libraryMappingKey(server.id, libraryId)];
      for (const entry of loaded.items) {
        const itemKey = sourceItemKey({
          sourceId: entry.sourceId,
          userId: entry.userId,
          itemId: entry.id,
        });
        const manualCategories = manualMap[itemKey] ?? manualMap[entry.id];
        const classification = classifyWork({
          kind: entry.kind,
          genres: entry.genres,
          tags: entry.tags,
          productionLocations: entry.productionLocations,
          libraryName: entry.libraryName ?? loaded.manifest.libraryName,
          manualCategories,
          libraryMappedCategories: mappedCategories,
        });
        if (options?.category && !classification.categories.includes(options.category)) {
          continue;
        }
        matches.push({ entry, classification });
      }
    }
  }

  return matches;
}
