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
  driftThresholdSec?: number;
}

interface PendingListLoad {
  listVersion: number;
  items: readonly DanmakuComment[];
}

interface SeekRecord {
  position: number;
  atMs: number;
}

interface ClockAnchor {
  position: number;
  paused: boolean;
  rate: number;
  atMs: number;
}

const DEFAULT_SEEK_DEDUP_WINDOW_MS = 250;
const DEFAULT_SEEK_DEDUP_EPSILON_SEC = 0.05;
const DEFAULT_DRIFT_THRESHOLD_SEC = 0.3;

/**
 * Decouples danmaku native bridge operations into 4 explicit commands:
 * `loadList`, `syncClock`, `seek`, and `clear`.
 *
 * Prevents playback position ticks from re-uploading the full danmaku list or
 * flooding the native clock with 5Hz re-anchors, freezes the native monotonic
 * clock while buffering, buffers pre-mount loads, and deduplicates echo seeks.
 */
export class DanmakuPlaybackSync {
  private target: DanmakuCommandTarget | null = null;
  private overlayInstanceId = 0;
  private loadedOverlayInstanceId: number | null = null;
  private loadedListVersion: number | null = null;
  private pendingLoad: PendingListLoad | null = null;
  private lastClock: DanmakuClockState | null = null;
  private lastSentAnchor: ClockAnchor | null = null;
  private lastSeek: SeekRecord | null = null;
  private readonly now: () => number;
  private readonly seekDedupWindowMs: number;
  private readonly seekDedupEpsilonSec: number;
  private readonly driftThresholdSec: number;

  constructor(options: DanmakuPlaybackSyncOptions = {}) {
    this.now = options.now ?? Date.now;
    this.seekDedupWindowMs = options.seekDedupWindowMs ?? DEFAULT_SEEK_DEDUP_WINDOW_MS;
    this.seekDedupEpsilonSec = options.seekDedupEpsilonSec ?? DEFAULT_SEEK_DEDUP_EPSILON_SEC;
    this.driftThresholdSec = options.driftThresholdSec ?? DEFAULT_DRIFT_THRESHOLD_SEC;
  }

  attach(target: DanmakuCommandTarget | null): void {
    if (target === this.target) return;
    this.target = target;
    if (!target) {
      this.lastSentAnchor = null;
      return;
    }

    this.overlayInstanceId += 1;
    this.loadedOverlayInstanceId = null;
    this.loadedListVersion = null;
    this.lastSentAnchor = null;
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
      this.lastSentAnchor = null;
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
    const effectivePaused = clock.paused || clock.buffering || Boolean(clock.internalHold);
    this.lastSentAnchor = {
      position: clock.position,
      paused: effectivePaused,
      rate: clock.rate,
      atMs: this.now(),
    };
    this.target.command("syncClock", {
      position: clock.position,
      paused: effectivePaused,
      rate: clock.rate,
      seek: false,
    });
  }

  /**
   * Re-anchors the native clock on periodic `time-pos` ticks ONLY when discrete
   * playback state changed or measured position drifted beyond `driftThresholdSec`.
   */
  syncPositionIfDrifted(clock: DanmakuClockState): boolean {
    this.lastClock = { ...clock };
    if (!this.target) return false;
    const effectivePaused = clock.paused || clock.buffering || Boolean(clock.internalHold);
    const nowMs = this.now();
    const anchor = this.lastSentAnchor;
    if (anchor) {
      const sameState =
        anchor.paused === effectivePaused && Math.abs(anchor.rate - clock.rate) <= 1e-4;
      if (sameState) {
        const expectedPos = anchor.paused
          ? anchor.position
          : anchor.position + Math.max(0, nowMs - anchor.atMs) / 1000 * anchor.rate;
        const threshold = anchor.paused ? 1e-3 : this.driftThresholdSec;
        if (Math.abs(clock.position - expectedPos) <= threshold) {
          return false;
        }
      }
    }
    this.syncClock(clock);
    return true;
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
    const effectivePaused = clock.paused || clock.buffering || Boolean(clock.internalHold);
    this.lastSentAnchor = {
      position,
      paused: effectivePaused,
      rate: clock.rate,
      atMs: nowMs,
    };
    this.target.command("syncClock", {
      position,
      paused: effectivePaused,
      rate: clock.rate,
      seek: true,
    });
  }

  clear(): void {
    this.pendingLoad = null;
    this.loadedListVersion = null;
    this.loadedOverlayInstanceId = null;
    this.lastSentAnchor = null;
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
      const effectivePaused =
        this.lastClock.paused || this.lastClock.buffering || Boolean(this.lastClock.internalHold);
      this.lastSentAnchor = {
        position: this.lastClock.position,
        paused: effectivePaused,
        rate: this.lastClock.rate,
        atMs: this.now(),
      };
      this.target.command("syncClock", {
        position: this.lastClock.position,
        paused: effectivePaused,
        rate: this.lastClock.rate,
        seek: true,
      });
    }
  }
}
