import type { MusicQueueItem, RepeatMode } from "./types";

export interface MusicQueuePlayResult {
  action: "play";
  entry: MusicQueueItem;
  generationId: number;
}

export type MusicQueueNextResult =
  | MusicQueuePlayResult
  | { action: "replay"; entry: MusicQueueItem; generationId: number }
  | { action: "stop" };

export type MusicQueuePreviousResult =
  | { action: "restart"; entry: MusicQueueItem }
  | MusicQueuePlayResult
  | { action: "stop" };

export type MusicQueueNextReason = "eof" | "manual";

export interface MusicQueueSnapshot {
  entries: MusicQueueItem[];
  currentId: string | null;
  manualNextIds: string[];
  history: MusicQueueItem[];
  shufflePlayed: string[];
  shuffle: boolean;
  repeatMode: RepeatMode;
  generationId: number;
  entryCounter: number;
}

/**
 * Deterministic queue state machine for music playback.
 *
 * Ordering rules:
 * - `entries` is the canonical queue (context order plus appended / play-next entries).
 * - `currentId` points into `entries` by unique `queueEntryId`.
 * - `manualNextIds` is a LIFO stack of entries added with `playNext`; those entries always
 *   play before sequential or shuffled order, and are also physically inserted right after
 *   the current entry in `entries` so normal-mode navigation stays consistent.
 * - `history` is the real playback history stack, used by shuffle-mode `previous`.
 */
export class MusicQueueEngine {
  private entries: MusicQueueItem[] = [];
  private currentId: string | null = null;
  private manualNextIds: string[] = [];
  private history: MusicQueueItem[] = [];
  private shufflePlayed = new Set<string>();
  private shuffle = false;
  private repeatMode: RepeatMode = "off";
  private generationId = 0;
  private entryCounter = 0;
  private readonly rng: () => number;

  constructor(rng: () => number = Math.random) {
    this.rng = rng;
  }

  setContextQueue(tracks: MusicQueueItem[], startIndex = 0): void {
    const used = new Set<string>();
    const normalized = tracks.map((track) => {
      const entry =
        track.queueEntryId && !used.has(track.queueEntryId)
          ? { ...track }
          : this.createEntry(track);
      used.add(entry.queueEntryId);
      return entry;
    });
    this.entries = normalized;
    this.manualNextIds = [];
    this.history = [];
    this.shufflePlayed.clear();
    if (normalized.length === 0) {
      this.currentId = null;
    } else {
      const index = Math.max(0, Math.min(Math.trunc(startIndex), normalized.length - 1));
      this.currentId = normalized[index].queueEntryId;
      this.shufflePlayed.add(normalized[index].queueEntryId);
    }
    this.generationId += 1;
  }

  playSingle(track: MusicQueueItem): void {
    const entry = { ...track };
    this.entries = [entry];
    this.currentId = entry.queueEntryId;
    this.manualNextIds = [];
    this.history = [];
    this.shufflePlayed.clear();
    this.shufflePlayed.add(entry.queueEntryId);
    this.generationId += 1;
  }

  playNext(track: MusicQueueItem): MusicQueueItem {
    const entry = this.createEntry(track);
    const currentIndex = this.currentIndex();
    const insertIndex = currentIndex >= 0 ? currentIndex + 1 : 0;
    this.entries.splice(insertIndex, 0, entry);
    this.manualNextIds.push(entry.queueEntryId);
    return entry;
  }

  appendToQueue(track: MusicQueueItem): MusicQueueItem {
    const entry = this.createEntry(track);
    this.entries.push(entry);
    return entry;
  }

  removeEntry(queueEntryId: string): boolean {
    const index = this.entries.findIndex((entry) => entry.queueEntryId === queueEntryId);
    if (index < 0) return false;

    const wasCurrent = this.currentId === queueEntryId;
    this.entries.splice(index, 1);
    this.manualNextIds = this.manualNextIds.filter((id) => id !== queueEntryId);
    this.shufflePlayed.delete(queueEntryId);

    if (!wasCurrent) return true;

    this.currentId = null;
    this.generationId += 1;

    if (this.entries.length === 0) return true;

    const manualNext = this.consumeManualNext();
    if (manualNext) {
      this.activateEntry(manualNext);
      return true;
    }

    if (this.shuffle) {
      const picked = this.pickShuffleEntry();
      if (picked) this.activateEntry(picked);
      return true;
    }

    if (index < this.entries.length) {
      this.activateEntry(this.entries[index]);
    } else if (this.repeatMode === "all") {
      this.activateEntry(this.entries[0]);
    }
    return true;
  }

  jumpToEntry(queueEntryId: string): boolean {
    const entry = this.findEntry(queueEntryId);
    if (!entry) return false;

    const current = this.getCurrent();
    if (current && current.queueEntryId !== entry.queueEntryId) {
      this.history.push(current);
    }
    this.manualNextIds = this.manualNextIds.filter((id) => id !== entry.queueEntryId);
    this.currentId = entry.queueEntryId;
    this.shufflePlayed.add(entry.queueEntryId);
    this.generationId += 1;
    return true;
  }

  next(reason: MusicQueueNextReason): MusicQueueNextResult {
    const current = this.getCurrent();
    if (reason === "eof" && this.repeatMode === "one" && current) {
      return { action: "replay", entry: current, generationId: this.generationId };
    }

    const manualNext = this.consumeManualNext();
    if (manualNext) {
      return this.playEntry(manualNext);
    }

    if (this.entries.length === 0) {
      this.stopPlayback();
      return { action: "stop" };
    }

    if (this.shuffle) {
      const picked = this.pickShuffleEntry();
      if (!picked) {
        this.stopPlayback();
        return { action: "stop" };
      }
      return this.playEntry(picked);
    }

    const index = this.currentIndex();
    const nextIndex = index + 1;
    if (nextIndex < this.entries.length) {
      return this.playEntry(this.entries[nextIndex]);
    }
    if (this.repeatMode === "all") {
      return this.playEntry(this.entries[0]);
    }
    this.stopPlayback();
    return { action: "stop" };
  }

  previous(currentPositionSeconds: number): MusicQueuePreviousResult {
    const current = this.getCurrent();
    if (!current) return { action: "stop" };

    if (currentPositionSeconds > 3) {
      return { action: "restart", entry: current };
    }

    if (this.shuffle) {
      while (this.history.length > 0) {
        const candidate = this.history.pop()!;
        if (candidate.queueEntryId === current.queueEntryId) continue;
        const existing = this.findEntry(candidate.queueEntryId);
        if (!existing) continue;
        return this.playEntry(existing, false);
      }
      return { action: "restart", entry: current };
    }

    const index = this.currentIndex();
    const previousIndex = index - 1;
    if (previousIndex >= 0) {
      const target = this.entries[previousIndex];
      if (target.queueEntryId !== current.queueEntryId) {
        return this.playEntry(target, false);
      }
      return { action: "restart", entry: current };
    }
    if (this.repeatMode === "all") {
      const target = this.entries[this.entries.length - 1];
      if (target.queueEntryId !== current.queueEntryId) {
        return this.playEntry(target, false);
      }
      return { action: "restart", entry: current };
    }
    return { action: "restart", entry: current };
  }

  setShuffle(enabled: boolean): void {
    if (this.shuffle === enabled) return;
    this.shuffle = enabled;
    if (enabled) {
      this.shufflePlayed.clear();
      const current = this.getCurrent();
      if (current) this.shufflePlayed.add(current.queueEntryId);
      for (const entry of this.history) {
        this.shufflePlayed.add(entry.queueEntryId);
      }
    }
  }

  setRepeatMode(mode: RepeatMode): void {
    this.repeatMode = mode;
  }

  clear(): void {
    this.entries = [];
    this.currentId = null;
    this.manualNextIds = [];
    this.history = [];
    this.shufflePlayed.clear();
    this.generationId += 1;
  }

  createSnapshot(): MusicQueueSnapshot {
    return {
      entries: this.entries.slice(),
      currentId: this.currentId,
      manualNextIds: this.manualNextIds.slice(),
      history: this.history.slice(),
      shufflePlayed: Array.from(this.shufflePlayed),
      shuffle: this.shuffle,
      repeatMode: this.repeatMode,
      generationId: this.generationId,
      entryCounter: this.entryCounter,
    };
  }

  restoreSnapshot(snapshot: MusicQueueSnapshot): void {
    this.entries = snapshot.entries.slice();
    this.currentId = snapshot.currentId;
    this.manualNextIds = snapshot.manualNextIds.slice();
    this.history = snapshot.history.slice();
    this.shufflePlayed = new Set(snapshot.shufflePlayed);
    this.shuffle = snapshot.shuffle;
    this.repeatMode = snapshot.repeatMode;
    this.generationId = snapshot.generationId;
    this.entryCounter = snapshot.entryCounter;
  }

  isStaleGeneration(generationId: number): boolean {
    return generationId !== this.generationId;
  }

  getCurrent(): MusicQueueItem | null {
    if (this.currentId === null) return null;
    return this.findEntry(this.currentId);
  }

  getEntries(): MusicQueueItem[] {
    return this.entries.slice();
  }

  /** Manual up-next entries in the order they will play (top of stack first). */
  getUpNext(): MusicQueueItem[] {
    const result: MusicQueueItem[] = [];
    for (let i = this.manualNextIds.length - 1; i >= 0; i -= 1) {
      const entry = this.findEntry(this.manualNextIds[i]);
      if (entry) result.push(entry);
    }
    return result;
  }

  getGenerationId(): number {
    return this.generationId;
  }

  getRepeatMode(): RepeatMode {
    return this.repeatMode;
  }

  isShuffleEnabled(): boolean {
    return this.shuffle;
  }

  private createEntry(track: MusicQueueItem): MusicQueueItem {
    this.entryCounter += 1;
    return {
      ...track,
      queueEntryId: `${track.sourceId}:${track.itemId}:${this.entryCounter}`,
    };
  }

  private findEntry(queueEntryId: string): MusicQueueItem | null {
    for (const entry of this.entries) {
      if (entry.queueEntryId === queueEntryId) return entry;
    }
    return null;
  }

  private currentIndex(): number {
    if (this.currentId === null) return -1;
    return this.entries.findIndex((entry) => entry.queueEntryId === this.currentId);
  }

  private consumeManualNext(): MusicQueueItem | null {
    while (this.manualNextIds.length > 0) {
      const id = this.manualNextIds.pop()!;
      const entry = this.findEntry(id);
      if (!entry) continue;
      return entry;
    }
    return null;
  }

  private activateEntry(entry: MusicQueueItem): void {
    this.currentId = entry.queueEntryId;
    this.shufflePlayed.add(entry.queueEntryId);
  }

  private playEntry(entry: MusicQueueItem, recordHistory = true): MusicQueuePlayResult {
    const current = this.getCurrent();
    if (recordHistory && current && current.queueEntryId !== entry.queueEntryId) {
      this.history.push(current);
    }
    this.activateEntry(entry);
    this.generationId += 1;
    return { action: "play", entry, generationId: this.generationId };
  }

  private stopPlayback(): void {
    this.currentId = null;
  }

  private pickShuffleEntry(): MusicQueueItem | null {
    const currentId = this.currentId;
    let candidates = this.entries.filter(
      (entry) => entry.queueEntryId !== currentId && !this.shufflePlayed.has(entry.queueEntryId),
    );
    if (candidates.length === 0) {
      if (this.repeatMode !== "all") return null;
      this.shufflePlayed.clear();
      candidates = this.entries.filter((entry) => entry.queueEntryId !== currentId);
      if (candidates.length === 0) {
        candidates = this.entries.slice();
      }
    }
    const index = Math.min(candidates.length - 1, Math.floor(this.rng() * candidates.length));
    return candidates[index];
  }
}
