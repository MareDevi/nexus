import { expect, test } from "nsh/test";
import { routePlayerKeyEvent } from "./keyRouting";

test("open popover passes navigation, playback, and shader/mpv keys through while Escape closes it", () => {
  const ctx = {
    activePopover: "tracks",
    scrubbing: false,
    hasNextCountdown: false,
  };

  for (const event of [
    { key: " " },
    { key: "Enter" },
    { key: "ArrowLeft" },
    { key: "ArrowRight" },
    { key: "ArrowUp" },
    { key: "ArrowDown" },
    { key: "f" },
    { key: "m" },
    { key: "i" },
    { key: "1", modifiers: { control: true } },
  ]) {
    expect(routePlayerKeyEvent(event, ctx)).toEqual({ kind: "pass-to-popover" });
  }

  expect(routePlayerKeyEvent({ key: "Escape" }, ctx)).toEqual({
    kind: "close-popover",
  });
});

test("scrubbing with Escape cancels scrub without seeking", () => {
  expect(
    routePlayerKeyEvent(
      { key: "Escape" },
      { activePopover: null, scrubbing: true, hasNextCountdown: false },
    ),
  ).toEqual({ kind: "cancel-scrub" });

  // Open popover still takes precedence over scrub cancellation
  expect(
    routePlayerKeyEvent(
      { key: "Escape" },
      { activePopover: "speed", scrubbing: true, hasNextCountdown: false },
    ),
  ).toEqual({ kind: "close-popover" });
});

test("closed popover routes playback shortcuts, mpv/shader keys, and suppresses skip during next countdown", () => {
  const closed = {
    activePopover: null,
    scrubbing: false,
    hasNextCountdown: false,
  };

  expect(routePlayerKeyEvent({ key: " " }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "togglePause" },
  });
  expect(routePlayerKeyEvent({ key: "ArrowLeft" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "seekRelative", seconds: -10 },
  });
  expect(routePlayerKeyEvent({ key: "ArrowRight" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "seekRelative", seconds: 10 },
  });
  expect(routePlayerKeyEvent({ key: "ArrowUp" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "volumeDelta", delta: 5 },
  });
  expect(routePlayerKeyEvent({ key: "ArrowDown" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "volumeDelta", delta: -5 },
  });
  expect(routePlayerKeyEvent({ key: "Enter" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "skipActiveSegment" },
  });
  expect(routePlayerKeyEvent({ key: "Escape" }, closed)).toEqual({
    kind: "player-shortcut",
    action: { type: "escape" },
  });
  expect(
    routePlayerKeyEvent({ key: "1", modifiers: { control: true } }, closed),
  ).toEqual({
    kind: "mpv-or-shader-key",
    mpvKey: "Ctrl+1",
  });
  expect(
    routePlayerKeyEvent({ key: "Control", modifiers: { control: true } }, closed),
  ).toEqual({ kind: "ignore" });

  expect(
    routePlayerKeyEvent(
      { key: "Enter" },
      { activePopover: null, scrubbing: false, hasNextCountdown: true },
    ),
  ).toEqual({ kind: "ignore" });
});
