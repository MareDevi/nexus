import { expect, test } from "nsh/test";
import { MusicQueueEngine, type MusicQueueNextResult } from "./queue";
import type { MusicQueueItem } from "./types";

function makeTrack(queueEntryId: string, itemId = queueEntryId): MusicQueueItem {
  return {
    queueEntryId,
    sourceId: "srv",
    itemId,
    name: `Track ${itemId}`,
    artists: ["Artist"],
    durationSeconds: 180,
  };
}

function expectPlay(
  result: MusicQueueNextResult,
  queueEntryId: string,
): { action: "play"; entry: MusicQueueItem; generationId: number } {
  if (result.action !== "play") throw new Error(`expected play, got ${result.action}`);
  expect(result.entry.queueEntryId).toBe(queueEntryId);
  return result;
}

test("setContextQueue replaces the queue, sets start index and invalidates old generations", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 1);
  const loadedGeneration = queue.getGenerationId();

  expect(queue.getCurrent()?.queueEntryId).toBe("b");
  expect(queue.getEntries().map((entry) => entry.queueEntryId)).toEqual(["a", "b", "c"]);
  expect(queue.isStaleGeneration(loadedGeneration)).toBe(false);

  queue.setContextQueue([makeTrack("x"), makeTrack("y")], 0);
  expect(queue.getCurrent()?.queueEntryId).toBe("x");
  expect(queue.getEntries().map((entry) => entry.queueEntryId)).toEqual(["x", "y"]);
  expect(queue.getGenerationId()).toBe(loadedGeneration + 1);
  expect(queue.isStaleGeneration(loadedGeneration)).toBe(true);
});

test("playSingle replaces the queue and clears manual up-next entries", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b")], 0);
  queue.playNext(makeTrack("m"));
  const before = queue.getGenerationId();

  queue.playSingle(makeTrack("solo"));

  expect(queue.getEntries().map((entry) => entry.queueEntryId)).toEqual(["solo"]);
  expect(queue.getCurrent()?.queueEntryId).toBe("solo");
  expect(queue.getUpNext()).toEqual([]);
  expect(queue.getGenerationId()).toBe(before + 1);
  expect(queue.next("manual")).toEqual({ action: "stop" });
});

test("appendToQueue gives duplicate tracks unique entries and removeEntry removes only the target", () => {
  const queue = new MusicQueueEngine(() => 0);
  const first = queue.appendToQueue(makeTrack("ignored-1", "same-song"));
  const second = queue.appendToQueue(makeTrack("ignored-2", "same-song"));

  expect(first.queueEntryId).not.toBe(second.queueEntryId);
  expect(first.itemId).toBe("same-song");
  expect(second.itemId).toBe("same-song");
  expect(queue.getEntries().map((entry) => entry.queueEntryId)).toEqual([
    first.queueEntryId,
    second.queueEntryId,
  ]);

  expect(queue.jumpToEntry(first.queueEntryId)).toBe(true);
  const jumpGeneration = queue.getGenerationId();
  expect(queue.removeEntry(second.queueEntryId)).toBe(true);
  expect(queue.getCurrent()?.queueEntryId).toBe(first.queueEntryId);
  expect(queue.getGenerationId()).toBe(jumpGeneration);
  expect(queue.getEntries().map((entry) => entry.queueEntryId)).toEqual([first.queueEntryId]);
});

test("removeEntry on the current entry advances, wraps with repeat all, or stops when empty", () => {
  const queue = new MusicQueueEngine(() => 0);
  const a = makeTrack("a");
  const b = makeTrack("b");
  const c = makeTrack("c");
  queue.setContextQueue([a, b, c], 0);

  const generation = queue.getGenerationId();
  expect(queue.removeEntry(a.queueEntryId)).toBe(true);
  expect(queue.getCurrent()?.queueEntryId).toBe("b");
  expect(queue.getGenerationId()).toBe(generation + 1);

  queue.setContextQueue([makeTrack("d"), b, c], 2);
  queue.setRepeatMode("all");
  expect(queue.removeEntry(c.queueEntryId)).toBe(true);
  expect(queue.getCurrent()?.queueEntryId).toBe("d");

  const solo = makeTrack("solo");
  queue.setContextQueue([solo], 0);
  queue.setRepeatMode("off");
  const soloGeneration = queue.getGenerationId();
  expect(queue.removeEntry(solo.queueEntryId)).toBe(true);
  expect(queue.getCurrent()).toBeNull();
  expect(queue.getEntries()).toEqual([]);
  expect(queue.getGenerationId()).toBe(soloGeneration + 1);
});

test("removeEntry on a manual playNext entry does not disturb the current track", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b")], 0);
  const manual = queue.playNext(makeTrack("m"));
  const generation = queue.getGenerationId();

  expect(queue.removeEntry(manual.queueEntryId)).toBe(true);
  expect(queue.getCurrent()?.queueEntryId).toBe("a");
  expect(queue.getUpNext()).toEqual([]);
  expect(queue.getGenerationId()).toBe(generation);
  expectPlay(queue.next("manual"), "b");
});

test("playNext entries play before shuffled order in LIFO order", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 0);
  queue.setShuffle(true);
  const firstManual = queue.playNext(makeTrack("m1"));
  const secondManual = queue.playNext(makeTrack("m2"));

  expect(queue.getUpNext().map((entry) => entry.queueEntryId)).toEqual([
    secondManual.queueEntryId,
    firstManual.queueEntryId,
  ]);

  expectPlay(queue.next("manual"), secondManual.queueEntryId);
  expectPlay(queue.next("manual"), firstManual.queueEntryId);
  expectPlay(queue.next("manual"), "b");
  expectPlay(queue.next("manual"), "c");
  expect(queue.next("manual")).toEqual({ action: "stop" });
});

test("playNext preserves playback history so previous returns to the track before it", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 0);
  queue.setShuffle(true);
  const manual = queue.playNext(makeTrack("m"));

  expectPlay(queue.next("manual"), manual.queueEntryId);
  const back = queue.previous(0);
  if (back.action !== "play") throw new Error(`expected play, got ${back.action}`);
  expect(back.entry.queueEntryId).toBe("a");
});

test("next honors repeat one on eof, repeat all wrapping, and manual bypass of repeat one", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b")], 0);
  queue.setRepeatMode("one");

  const generation = queue.getGenerationId();
  const replay = queue.next("eof");
  if (replay.action !== "replay") throw new Error(`expected replay, got ${replay.action}`);
  expect(replay.entry.queueEntryId).toBe("a");
  expect(replay.generationId).toBe(generation);
  expect(queue.getCurrent()?.queueEntryId).toBe("a");

  expectPlay(queue.next("manual"), "b");
  queue.setRepeatMode("off");
  expect(queue.next("manual")).toEqual({ action: "stop" });

  queue.setContextQueue([makeTrack("x"), makeTrack("y")], 1);
  queue.setRepeatMode("all");
  expectPlay(queue.next("manual"), "x");
});

test("previous restarts past 3 seconds and otherwise steps back or wraps with repeat all", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 1);

  const generation = queue.getGenerationId();
  const restart = queue.previous(3.5);
  expect(restart.action).toBe("restart");
  if (restart.action !== "restart") throw new Error(`expected restart, got ${restart.action}`);
  expect(restart.entry.queueEntryId).toBe("b");
  expect(queue.getCurrent()?.queueEntryId).toBe("b");
  expect(queue.getGenerationId()).toBe(generation);

  const boundary = queue.previous(3);
  if (boundary.action !== "play") throw new Error(`expected play, got ${boundary.action}`);
  expect(boundary.entry.queueEntryId).toBe("a");
  expect(boundary.generationId).toBe(generation + 1);

  const head = queue.previous(1);
  expect(head.action).toBe("restart");
  if (head.action !== "restart") throw new Error(`expected restart, got ${head.action}`);
  expect(head.entry.queueEntryId).toBe("a");

  queue.setRepeatMode("all");
  const wrapped = queue.previous(0);
  if (wrapped.action !== "play") throw new Error(`expected play, got ${wrapped.action}`);
  expect(wrapped.entry.queueEntryId).toBe("c");
});

test("jumpToEntry records playback history so shuffle previous walks real history", () => {
  const picks = [0.99, 0];
  const queue = new MusicQueueEngine(() => picks.shift() ?? 0);
  queue.setContextQueue(
    [makeTrack("a"), makeTrack("b"), makeTrack("c"), makeTrack("d")],
    0,
  );
  queue.setShuffle(true);

  // Remaining candidates after "a": [b, c, d]; 0.99 picks "d".
  expectPlay(queue.next("manual"), "d");
  // Remaining: [b, c]; 0 picks "b".
  expectPlay(queue.next("manual"), "b");
  // Remaining: [c].
  expectPlay(queue.next("manual"), "c");

  const generation = queue.getGenerationId();
  const backOne = queue.previous(0);
  if (backOne.action !== "play") throw new Error(`expected play, got ${backOne.action}`);
  expect(backOne.entry.queueEntryId).toBe("b");
  expect(backOne.generationId).toBe(generation + 1);

  const backTwo = queue.previous(0);
  if (backTwo.action !== "play") throw new Error(`expected play, got ${backTwo.action}`);
  expect(backTwo.entry.queueEntryId).toBe("d");

  const backThree = queue.previous(0);
  if (backThree.action !== "play") throw new Error(`expected play, got ${backThree.action}`);
  expect(backThree.entry.queueEntryId).toBe("a");

  const exhausted = queue.previous(0);
  expect(exhausted.action).toBe("restart");

  // Jump records the previous entry in history as well.
  queue.setShuffle(false);
  queue.setContextQueue([makeTrack("p"), makeTrack("q"), makeTrack("r")], 0);
  queue.setShuffle(true);
  expect(queue.jumpToEntry("r")).toBe(true);
  const jumpedBack = queue.previous(0);
  if (jumpedBack.action !== "play") throw new Error(`expected play, got ${jumpedBack.action}`);
  expect(jumpedBack.entry.queueEntryId).toBe("p");
});

test("shuffle walks every entry once and reshuffles after exhaustion with repeat all", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 0);
  queue.setShuffle(true);
  queue.setRepeatMode("all");

  expectPlay(queue.next("manual"), "b");
  expectPlay(queue.next("manual"), "c");
  expectPlay(queue.next("manual"), "a");
  expectPlay(queue.next("manual"), "b");
});

test("jumpToEntry moves the cursor, pushes previous entry and increments generation", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 0);
  const generation = queue.getGenerationId();

  expect(queue.jumpToEntry("c")).toBe(true);
  expect(queue.getCurrent()?.queueEntryId).toBe("c");
  expect(queue.getGenerationId()).toBe(generation + 1);
  expect(queue.jumpToEntry("missing")).toBe(false);

  // After jumping to "c", normal previous walks back to "b" (entries order),
  // while shuffle previous pops the recorded "a" from history.
  queue.setShuffle(true);
  const back = queue.previous(0);
  if (back.action !== "play") throw new Error(`expected play, got ${back.action}`);
  expect(back.entry.queueEntryId).toBe("a");
});

test("rapid skipping makes earlier load generations stale", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b"), makeTrack("c")], 0);
  const firstLoadGeneration = queue.getGenerationId();

  const skipped = expectPlay(queue.next("manual"), "b");
  expect(skipped.generationId).toBe(firstLoadGeneration + 1);
  expect(queue.isStaleGeneration(firstLoadGeneration)).toBe(true);
  expect(queue.isStaleGeneration(skipped.generationId)).toBe(false);

  const skippedAgain = expectPlay(queue.next("manual"), "c");
  expect(queue.isStaleGeneration(skipped.generationId)).toBe(true);
  expect(queue.isStaleGeneration(skippedAgain.generationId)).toBe(false);
});

test("clear resets queue state and bumps generation", () => {
  const queue = new MusicQueueEngine(() => 0);
  queue.setContextQueue([makeTrack("a"), makeTrack("b")], 0);
  queue.playNext(makeTrack("m"));
  const generation = queue.getGenerationId();

  queue.clear();

  expect(queue.getCurrent()).toBeNull();
  expect(queue.getEntries()).toEqual([]);
  expect(queue.getUpNext()).toEqual([]);
  expect(queue.getGenerationId()).toBe(generation + 1);
  expect(queue.isStaleGeneration(generation)).toBe(true);
  expect(queue.next("manual")).toEqual({ action: "stop" });
});
