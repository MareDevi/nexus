import { expect, test } from "nsh/test";
import { homeSnapshotCacheTtl, loadShelvesInBatches, splitShelfBatches } from "./homeBatch";

test("homeSnapshotCacheTtl marks partial home snapshots stale (0ms) until all batches finish", () => {
  expect(homeSnapshotCacheTtl(true)).toBe(0);
  expect(homeSnapshotCacheTtl(false)).toBeUndefined();
});

test("splitShelfBatches splits 14 libraries into initial 6 then batches of 4 without truncation", () => {
  const views = Array.from({ length: 14 }, (_, idx) => ({ Id: `lib-${idx + 1}`, Name: `Library ${idx + 1}` }));
  const batches = splitShelfBatches(views, new Set(), 6, 4);
  expect(batches.map((b) => b.length)).toEqual([6, 4, 4]);
  expect(batches.flat().map((v) => v.Id)).toEqual(views.map((v) => v.Id));
});

test("splitShelfBatches skips hidden libraries", () => {
  const views = [
    { Id: "a", Name: "A" },
    { Id: "b", Name: "B" },
    { Id: "c", Name: "C" },
  ];
  const batches = splitShelfBatches(views, new Set(["b"]), 6, 4);
  expect(batches.flat().map((v) => v.Id)).toEqual(["a", "c"]);
});

test("loadShelvesInBatches emits incremental non-empty shelves and aborts when stale", async () => {
  const views = Array.from({ length: 10 }, (_, idx) => ({ Id: `lib-${idx + 1}` }));
  const emittedCounts: number[] = [];
  let alive = true;

  const finalShelves = await loadShelvesInBatches(
    views,
    new Set(),
    async (view) => (view.Id === "lib-3" ? [] : [{ Id: `item-${view.Id}` }]),
    {
      initialSize: 6,
      batchSize: 4,
      isCurrent: () => alive,
      onBatch: (accumulated) => {
        emittedCounts.push(accumulated.length);
      },
    },
  );

  // Batch 1 has 6 views, 1 empty -> 5; Batch 2 adds 4 -> 9 total
  expect(emittedCounts).toEqual([5, 9]);
  expect(finalShelves.length).toBe(9);

  // Now verify stale abort after batch 1
  const staleEmits: number[] = [];
  let calls = 0;
  alive = true;
  await loadShelvesInBatches(
    views,
    new Set(),
    async (view) => {
      calls++;
      if (calls === 6) alive = false;
      return [{ Id: `item-${view.Id}` }];
    },
    {
      initialSize: 6,
      batchSize: 4,
      isCurrent: () => alive,
      onBatch: (accumulated) => staleEmits.push(accumulated.length),
    },
  );
  expect(staleEmits).toEqual([]);
  expect(calls).toBe(6);
});
