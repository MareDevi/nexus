import type { DanmakuComment } from "./parser";

export interface DanmakuCommandTarget {
  command(name: string, args: Record<string, unknown>): void;
}

export interface DanmakuClockState {
  position: number;
  paused: boolean;
  buffering: boolean;
  internalHold?: boolean;
  rate: number;
}

export interface DanmakuSeekClockState {
  paused: boolean;
  buffering: boolean;
  internalHold?: boolean;
  rate: number;
}

export interface DanmakuPlaybackSyncOptions {
  now?: () => number;
  seekDedupWindowMs?: number;
  seekDedupEpsilonSec?: number;
}

interface PendingListLoad {
  listVersion: number;
  items: readonly DanmakuComment[];
}

interface SeekRecord {
  position: number;
  atMs: number;
}

const DEFAULT_SEEK_DEDUP_WINDOW_MS = 250;
const DEFAULT_SEEK_DEDUP_EPSILON_SEC = 0.05;

/**
 * Decouples danmaku native bridge operations into 4 explicit commands:
 * `loadList`, `syncClock`, `seek`, and `clear`.
 *
 * Prevents playback position ticks from re-uploading the full danmaku list,
 * freezes the native monotonic clock while buffering, buffers pre-mount loads,
 * and deduplicates immediate echo seeks.
 */
export class DanmakuPlaybackSync {
  private target: DanmakuCommandTarget | null = null;
  private overlayInstanceId = 0;
  private loadedOverlayInstanceId: number | null = null;
  private loadedListVersion: number | null = null;
  private pendingLoad: PendingListLoad | null = null;
  private lastClock: DanmakuClockState | null = null;
  private lastSeek: SeekRecord | null = null;
  private readonly now: () => number;
  private readonly seekDedupWindowMs: number;
  private readonly seekDedupEpsilonSec: number;

  constructor(options: DanmakuPlaybackSyncOptions = {}) {
    this.now = options.now ?? Date.now;
    this.seekDedupWindowMs = options.seekDedupWindowMs ?? DEFAULT_SEEK_DEDUP_WINDOW_MS;
    this.seekDedupEpsilonSec = options.seekDedupEpsilonSec ?? DEFAULT_SEEK_DEDUP_EPSILON_SEC;
  }

  attach(target: DanmakuCommandTarget | null): void {
    if (target === this.target) return;
    this.target = target;
    if (!target) return;

    this.overlayInstanceId += 1;
    this.loadedOverlayInstanceId = null;
    this.loadedListVersion = null;
    this.flushPendingLoad();
  }

  loadList(
    listVersion: number,
    items: readonly DanmakuComment[],
    initialClock?: DanmakuClockState,
  ): void {
    if (initialClock) {
      this.lastClock = { ...initialClock };
    }

    if (items.length === 0) {
      const hadLoaded = this.loadedListVersion !== null;
      this.pendingLoad = null;
      this.loadedListVersion = null;
      this.loadedOverlayInstanceId = null;
      if (hadLoaded) {
        this.target?.command("clear", {});
      }
      return;
    }

    this.pendingLoad = { listVersion, items };
    this.flushPendingLoad();
  }

  syncClock(clock: DanmakuClockState): void {
    this.lastClock = { ...clock };
    if (!this.target) return;
    this.target.command("syncClock", {
      position: clock.position,
      paused: clock.paused || clock.buffering || Boolean(clock.internalHold),
      rate: clock.rate,
      seek: false,
    });
  }

  seek(position: number, clock: DanmakuSeekClockState): void {
    const nowMs = this.now();
    if (
      this.lastSeek &&
      Math.abs(position - this.lastSeek.position) <= this.seekDedupEpsilonSec &&
      nowMs - this.lastSeek.atMs <= this.seekDedupWindowMs
    ) {
      return;
    }

    this.lastSeek = { position, atMs: nowMs };
    this.lastClock = {
      position,
      paused: clock.paused,
      buffering: clock.buffering,
      internalHold: clock.internalHold,
      rate: clock.rate,
    };

    if (!this.target) return;
    this.target.command("syncClock", {
      position,
      paused: clock.paused || clock.buffering || Boolean(clock.internalHold),
      rate: clock.rate,
      seek: true,
    });
  }

  clear(): void {
    this.pendingLoad = null;
    this.loadedListVersion = null;
    this.loadedOverlayInstanceId = null;
    this.lastSeek = null;
    this.target?.command("clear", {});
  }

  private flushPendingLoad(): void {
    if (!this.target || !this.pendingLoad) return;
    const { listVersion, items } = this.pendingLoad;
    if (
      this.loadedOverlayInstanceId === this.overlayInstanceId &&
      this.loadedListVersion === listVersion
    ) {
      return;
    }

    this.target.command("loadDanmaku", { items });
    this.loadedOverlayInstanceId = this.overlayInstanceId;
    this.loadedListVersion = listVersion;

    if (this.lastClock) {
      this.target.command("syncClock", {
        position: this.lastClock.position,
        paused: this.lastClock.paused || this.lastClock.buffering || Boolean(this.lastClock.internalHold),
        rate: this.lastClock.rate,
        seek: true,
      });
    }
  }
}
