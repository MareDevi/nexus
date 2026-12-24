export interface CacheEntry<T> {
  data: T;
  updatedAt: number;
}

/**
 * Bounded in-memory LRU Stale-While-Revalidate cache.
 */
export class LruSwrCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly staleMs: number;

  constructor(maxEntries: number, staleMs: number) {
    this.maxEntries = Math.max(1, maxEntries);
    this.staleMs = Math.max(0, staleMs);
  }

  get(key: string): CacheEntry<T> | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    // Refresh recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry;
  }

  set(key: string, data: T, now = Date.now()): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { data, updatedAt: now });
  }

  isStale(key: string, now = Date.now()): boolean {
    const entry = this.store.get(key);
    if (!entry) return true;
    return now - entry.updatedAt >= this.staleMs;
  }

  clear(): void {
    this.store.clear();
  }
}

export function parseJsonSafe<T>(raw: string): T | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
