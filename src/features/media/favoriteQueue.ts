export interface FavoriteToggleResult {
  status: "confirmed" | "failed" | "stale" | "noop";
  itemId?: string;
  favorite?: boolean;
}

interface FavoriteQueueEntry {
  confirmed: boolean;
  desired: boolean;
  inFlight: boolean;
  revision: number;
  hooks: FavoriteWriteHooks;
  waiters: Array<{ revision: number; resolve: (result: FavoriteToggleResult) => void }>;
}

export interface FavoriteWriteHooks {
  write: (target: boolean) => Promise<void>;
  isAlive: () => boolean;
  onConfirmed: (target: boolean, settled: boolean) => void;
  onRollback: (confirmed: boolean, err: unknown) => void;
}

export class FavoriteWriteQueue {
  private entries = new Map<string, FavoriteQueueEntry>();

  clear(): void {
    for (const entry of this.entries.values()) {
      for (const waiter of entry.waiters) waiter.resolve({ status: "stale" });
    }
    this.entries.clear();
  }

  enqueue(
    queueKey: string,
    itemId: string,
    prevFav: boolean,
    nextFav: boolean,
    hooks: FavoriteWriteHooks,
  ): Promise<FavoriteToggleResult> {
    let entry = this.entries.get(queueKey);
    if (!entry) {
      entry = {
        confirmed: prevFav,
        desired: nextFav,
        inFlight: false,
        revision: 0,
        hooks,
        waiters: [],
      };
      this.entries.set(queueKey, entry);
    } else {
      entry.desired = nextFav;
      entry.hooks = hooks;
    }

    const myRevision = ++entry.revision;
    const resultPromise = new Promise<FavoriteToggleResult>((resolve) => {
      entry!.waiters.push({ revision: myRevision, resolve });
    });

    if (entry.inFlight) return resultPromise;

    entry.inFlight = true;
    const flushWaiters = (status: "confirmed" | "failed", favorite: boolean) => {
      const waiters = entry!.waiters.splice(0);
      for (const waiter of waiters) {
        const waiterStatus =
          status === "confirmed" && waiter.revision !== entry!.revision ? "stale" : status;
        waiter.resolve({ status: waiterStatus, itemId, favorite });
      }
    };

    void (async () => {
      try {
        while (this.entries.get(queueKey) === entry && entry.desired !== entry.confirmed) {
          const target = entry.desired;
          const attemptRevision = entry.revision;
          try {
            await entry.hooks.write(target);
            if (this.entries.get(queueKey) !== entry || !entry.hooks.isAlive()) {
              flushWaiters("failed", entry.confirmed);
              return;
            }
            entry.confirmed = target;
            const settled = entry.desired === entry.confirmed;
            entry.hooks.onConfirmed(target, settled);
            if (settled) {
              flushWaiters("confirmed", target);
            }
          } catch (err) {
            if (this.entries.get(queueKey) !== entry || !entry.hooks.isAlive()) {
              flushWaiters("failed", entry.confirmed);
              return;
            }
            if (entry.revision !== attemptRevision) {
              continue;
            }
            entry.desired = entry.confirmed;
            entry.hooks.onRollback(entry.confirmed, err);
            flushWaiters("failed", entry.confirmed);
            return;
          }
        }
        if (entry.waiters.length > 0) {
          flushWaiters("confirmed", entry.confirmed);
        }
      } finally {
        entry.inFlight = false;
        if (this.entries.get(queueKey) === entry && entry.waiters.length === 0) {
          this.entries.delete(queueKey);
        }
      }
    })();

    return resultPromise;
  }
}
