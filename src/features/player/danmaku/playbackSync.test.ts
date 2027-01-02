import { expect, test } from "nsh/test";
import type { DanmakuComment } from "./parser";
import { DanmakuPlaybackSync, type DanmakuCommandTarget } from "./playbackSync";

interface RecordedCommand {
  name: string;
  args: Record<string, unknown>;
}

function createMockOverlay(): { target: DanmakuCommandTarget; calls: RecordedCommand[] } {
  const calls: RecordedCommand[] = [];
  return {
    calls,
    target: {
      command(name, args) {
        calls.push({ name, args });
      },
    },
  };
}

const SAMPLE_COMMENTS: DanmakuComment[] = [
  { time: 1.0, mode: "scroll", color: 0xffffff, text: "hello", fontSize: 24 },
  { time: 2.5, mode: "top", color: 0xff0000, text: "pinned", fontSize: 24 },
];

test("loads list once across 10 position updates and pause/resume/rate/buffering transitions, freezing clock while buffering", () => {
  const overlay = createMockOverlay();
  const sync = new DanmakuPlaybackSync();
  sync.attach(overlay.target);

  sync.loadList(1, SAMPLE_COMMENTS, {
    position: 0,
    paused: false,
    buffering: false,
    rate: 1.0,
  });

  // Simulate 10 playback position updates + pause/resume/rate/buffering changes
  for (let i = 1; i <= 10; i++) {
    sync.syncClock({
      position: i * 1.5,
      paused: i === 3,
      buffering: i === 6,
      rate: i >= 8 ? 1.5 : 1.0,
    });
  }

  const loadCalls = overlay.calls.filter((c) => c.name === "loadDanmaku");
  expect(loadCalls.length).toBe(1);

  const clearCalls = overlay.calls.filter((c) => c.name === "clear");
  expect(clearCalls.length).toBe(0);

  const nonSeekSyncCalls = overlay.calls.filter(
    (c) => c.name === "syncClock" && c.args.seek === false,
  );
  expect(nonSeekSyncCalls.length).toBe(10);

  // Tick 6 had paused=false, buffering=true -> native clock must freeze (paused: true, seek: false)
  expect(nonSeekSyncCalls[5]?.args).toEqual({
    position: 9.0,
    paused: true,
    rate: 1.0,
    seek: false,
  });

  // Tick 8 had rate=1.5, paused=false, buffering=false -> native clock resumes at 1.5x
  expect(nonSeekSyncCalls[7]?.args).toEqual({
    position: 12.0,
    paused: false,
    rate: 1.5,
    seek: false,
  });
});

test("flushes pre-mount list once when overlay ref attaches and deduplicates same (overlay, version)", () => {
  const overlay = createMockOverlay();
  const sync = new DanmakuPlaybackSync();

  sync.loadList(1, SAMPLE_COMMENTS, {
    position: 12.0,
    paused: false,
    buffering: false,
    rate: 1.0,
  });
  expect(overlay.calls.length).toBe(0);

  sync.attach(overlay.target);
  expect(overlay.calls.map((c) => c.name)).toEqual(["loadDanmaku", "syncClock"]);
  expect(overlay.calls[1]?.args).toEqual({
    position: 12.0,
    paused: false,
    rate: 1.0,
    seek: true,
  });

  // Re-attaching the same ref or re-calling loadList with same version is a no-op
  sync.attach(overlay.target);
  sync.loadList(1, SAMPLE_COMMENTS);
  expect(overlay.calls.filter((c) => c.name === "loadDanmaku").length).toBe(1);
});

test("deduplicates immediate echo seeks at the same position and resets on clear", () => {
  let fakeNow = 1000;
  const overlay = createMockOverlay();
  const sync = new DanmakuPlaybackSync({ now: () => fakeNow });
  sync.attach(overlay.target);

  sync.seek(42.0, { paused: false, buffering: false, rate: 1.0 });
  fakeNow += 50;
  sync.seek(42.02, { paused: false, buffering: false, rate: 1.0 });
  expect(overlay.calls.length).toBe(1);
  expect(overlay.calls[0]).toEqual({
    name: "syncClock",
    args: { position: 42.0, paused: false, rate: 1.0, seek: true },
  });

  // Seeking to a distinct position goes through immediately
  fakeNow += 50;
  sync.seek(90.0, { paused: false, buffering: true, rate: 1.25 });
  expect(overlay.calls.length).toBe(2);
  expect(overlay.calls[1]).toEqual({
    name: "syncClock",
    args: { position: 90.0, paused: true, rate: 1.25, seek: true },
  });

  // Clear sends native clear and allows same position seek again
  sync.clear();
  expect(overlay.calls[2]).toEqual({ name: "clear", args: {} });
  sync.seek(90.0, { paused: false, buffering: false, rate: 1.0 });
  expect(overlay.calls.length).toBe(4);
});

test("render holds freeze a late overlay, seeks and ticks until the actual frame", () => {
  const overlay = createMockOverlay();
  const sync = new DanmakuPlaybackSync();
  const clock = { position: 80, paused: false, buffering: false, internalHold: true, rate: 1 };
  sync.loadList(1, SAMPLE_COMMENTS, clock);
  sync.attach(overlay.target);
  sync.seek(85, clock);
  sync.syncClock({ ...clock, position: 85 });
  sync.syncClock({ ...clock, position: 85.1, internalHold: false });
  const ticks = overlay.calls.filter(c => c.name === "syncClock");
  expect(ticks.map(c => c.args.paused)).toEqual([true, true, true, false]);
  expect(ticks[3]?.args.position).toBe(85.1);
});

test("syncPositionIfDrifted suppresses steady 5Hz time-pos ticks and re-anchors on drift > 300ms", () => {
  let fakeNow = 10_000;
  const overlay = createMockOverlay();
  const sync = new DanmakuPlaybackSync({ now: () => fakeNow });
  sync.attach(overlay.target);

  sync.loadList(1, SAMPLE_COMMENTS, {
    position: 10.0,
    paused: false,
    buffering: false,
    rate: 1.0,
  });
  expect(overlay.calls.filter((c) => c.name === "syncClock").length).toBe(1);

  // Steady 200ms ticks with typical 40ms IPC lag must NOT re-anchor the native clock.
  for (let i = 1; i <= 10; i++) {
    fakeNow += 200;
    const sent = sync.syncPositionIfDrifted({
      position: 10.0 + i * 0.2 - 0.04,
      paused: false,
      buffering: false,
      rate: 1.0,
    });
    expect(sent).toBe(false);
  }
  expect(overlay.calls.filter((c) => c.name === "syncClock").length).toBe(1);

  // Sudden 0.8s jump (e.g. post-buffer resume or external seek) triggers a re-anchor.
  fakeNow += 200;
  const drifted = sync.syncPositionIfDrifted({
    position: 13.0,
    paused: false,
    buffering: false,
    rate: 1.0,
  });
  expect(drifted).toBe(true);
  const syncCalls = overlay.calls.filter((c) => c.name === "syncClock");
  expect(syncCalls.length).toBe(2);
  expect(syncCalls[1]?.args).toEqual({
    position: 13.0,
    paused: false,
    rate: 1.0,
    seek: false,
  });
});
