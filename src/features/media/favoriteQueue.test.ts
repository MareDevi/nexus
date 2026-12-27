import { expect, test } from "nsh/test";
import { FavoriteWriteQueue } from "./favoriteQueue";

test("FavoriteWriteQueue serializes rapid toggles, coalesces to latest intent, and marks superseded waiters stale", async () => {
  const queue = new FavoriteWriteQueue();
  const calls: boolean[] = [];
  const resolvers: Array<() => void> = [];

  const write = (target: boolean) => {
    calls.push(target);
    return new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
  };

  const confirmedEvents: Array<{ target: boolean; settled: boolean }> = [];
  const hooks = {
    write,
    isAlive: () => true,
    onConfirmed: (target: boolean, settled: boolean) => confirmedEvents.push({ target, settled }),
    onRollback: () => {},
  };

  // Click 1: false -> true (starts write #1)
  const p1 = queue.enqueue("k", "item-1", false, true, hooks);
  // Click 2 while write #1 in flight: true -> false
  const p2 = queue.enqueue("k", "item-1", true, false, hooks);
  // Click 3 while write #1 in flight: false -> true (coalesces back to true!)
  const p3 = queue.enqueue("k", "item-1", false, true, hooks);

  expect(calls).toEqual([true]);
  resolvers.shift()!();

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  // Only 1 network write was needed because final desired state matched confirmed state.
  expect(calls).toEqual([true]);
  expect(r1).toEqual({ status: "stale", itemId: "item-1", favorite: true });
  expect(r2).toEqual({ status: "stale", itemId: "item-1", favorite: true });
  expect(r3).toEqual({ status: "confirmed", itemId: "item-1", favorite: true });
  expect(confirmedEvents).toEqual([{ target: true, settled: true }]);
});

test("FavoriteWriteQueue sends follow-up write when final intent differs and rolls back on failure", async () => {
  const queue = new FavoriteWriteQueue();
  const calls: boolean[] = [];
  const rollbacks: boolean[] = [];
  let failNext = false;

  const hooks = {
    write: async (target: boolean) => {
      calls.push(target);
      if (failNext) throw new Error("network error");
    },
    isAlive: () => true,
    onConfirmed: () => {},
    onRollback: (confirmed: boolean) => rollbacks.push(confirmed),
  };

  failNext = true;
  const failed = await queue.enqueue("k", "item-2", false, true, hooks);
  expect(failed).toEqual({ status: "failed", itemId: "item-2", favorite: false });
  expect(rollbacks).toEqual([false]);
  expect(calls).toEqual([true]);
});
