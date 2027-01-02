import { expect, test } from "nsh/test";
import { MediaFocusCoordinator } from "./focusCoordinator";
import type { MediaFocusOwner } from "./types";

test("requestMusicFocus claims focus and notifies without pausing", () => {
  const events: MediaFocusOwner[] = [];
  let pauses = 0;
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => {
      pauses += 1;
      return true;
    },
    onFocusChanged: (owner) => events.push(owner),
  });

  expect(coordinator.getOwner()).toBe("none");
  coordinator.requestMusicFocus();

  expect(coordinator.getOwner()).toBe("music");
  expect(coordinator.hasAliveMusicSession()).toBe(true);
  expect(coordinator.isMusicSuspended()).toBe(false);
  expect(events).toEqual(["music"]);
  expect(pauses).toBe(0);
});

test("acquireVideoFocus pauses music, then releasing video restores focus without auto-resume", async () => {
  const events: MediaFocusOwner[] = [];
  const calls: string[] = [];
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: async () => {
      await Promise.resolve();
      calls.push("pause");
      return true;
    },
    onFocusChanged: (owner) => {
      calls.push(`focus:${owner}`);
      events.push(owner);
    },
  });

  coordinator.requestMusicFocus();
  calls.length = 0;
  events.length = 0;

  const acquired = await coordinator.acquireVideoFocus();
  expect(acquired).toEqual({ owner: "video", pausedMusic: true, pauseFailed: false });
  expect(coordinator.getOwner()).toBe("video");
  expect(coordinator.isMusicSuspended()).toBe(true);
  expect(calls).toEqual(["pause", "focus:video"]);

  // Repeated acquisition while video already owns focus is a no-op.
  const again = await coordinator.acquireVideoFocus();
  expect(again).toEqual({ owner: "video", pausedMusic: false, pauseFailed: false });
  expect(calls).toEqual(["pause", "focus:video"]);
  expect(coordinator.getOwner()).toBe("video");

  const released = coordinator.releaseVideoFocus();
  expect(released).toEqual({
    owner: "music",
    autoResumed: false,
    wasMusicSuspended: true,
  });
  expect(coordinator.getOwner()).toBe("music");
  expect(coordinator.isMusicSuspended()).toBe(false);
  expect(events).toEqual(["video", "music"]);
  expect(calls).toEqual(["pause", "focus:video", "focus:music"]);
  expect(calls.filter((call) => call === "pause")).toHaveLength(1);
});

test("releaseVideoFocus returns to none when the music session ended during video", async () => {
  const events: MediaFocusOwner[] = [];
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => true,
    onFocusChanged: (owner) => events.push(owner),
  });

  coordinator.requestMusicFocus();
  await coordinator.acquireVideoFocus();
  coordinator.releaseMusicFocus();

  expect(coordinator.getOwner()).toBe("video");
  expect(coordinator.hasAliveMusicSession()).toBe(false);

  const released = coordinator.releaseVideoFocus();
  expect(released).toEqual({
    owner: "none",
    autoResumed: false,
    wasMusicSuspended: true,
  });
  expect(coordinator.getOwner()).toBe("none");
  expect(events).toEqual(["music", "video", "none"]);
});

test("acquireVideoFocus leaves focus and suspension unchanged when pause fails or throws", async () => {
  for (const mode of ["false", "throw"] as const) {
    const events: MediaFocusOwner[] = [];
    const coordinator = new MediaFocusCoordinator({
      pauseMusic: () => {
        if (mode === "throw") throw new Error("pause failed");
        return false;
      },
      onFocusChanged: (owner) => events.push(owner),
    });
    coordinator.requestMusicFocus();
    events.length = 0;

    const acquired = await coordinator.acquireVideoFocus();

    expect(acquired).toEqual({ owner: "music", pausedMusic: false, pauseFailed: true });
    expect(coordinator.getOwner()).toBe("music");
    expect(coordinator.isMusicSuspended()).toBe(false);
    expect(events).toEqual([]);
  }
});

test("acquireVideoFocus from none neither pauses music nor resumes anything on release", async () => {
  const events: MediaFocusOwner[] = [];
  let pauses = 0;
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => {
      pauses += 1;
      return true;
    },
    onFocusChanged: (owner) => events.push(owner),
  });

  const acquired = await coordinator.acquireVideoFocus();
  expect(acquired).toEqual({ owner: "video", pausedMusic: false, pauseFailed: false });
  expect(pauses).toBe(0);

  const released = coordinator.releaseVideoFocus();
  expect(released).toEqual({
    owner: "none",
    autoResumed: false,
    wasMusicSuspended: false,
  });
  expect(coordinator.getOwner()).toBe("none");
  expect(pauses).toBe(0);
  expect(events).toEqual(["video", "none"]);
});

test("releaseVideoFocus is a no-op when focus is not held by video", () => {
  const events: MediaFocusOwner[] = [];
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => true,
    onFocusChanged: (owner) => events.push(owner),
  });

  coordinator.requestMusicFocus();
  const result = coordinator.releaseVideoFocus();

  expect(result).toEqual({
    owner: "music",
    autoResumed: false,
    wasMusicSuspended: false,
  });
  expect(coordinator.getOwner()).toBe("music");
  expect(events).toEqual(["music"]);
});

test("requestMusicFocus pauses video before transferring focus from video to music", async () => {
  const events: MediaFocusOwner[] = [];
  const order: string[] = [];
  let releasePause: () => void = () => undefined;
  const pausePromise = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => true,
    pauseVideo: () => {
      order.push("pause-video:start");
      return pausePromise.then(() => {
        order.push("pause-video:done");
      });
    },
    onFocusChanged: (owner) => {
      order.push(`focus:${owner}`);
      events.push(owner);
    },
  });

  await coordinator.acquireVideoFocus();
  order.length = 0;
  events.length = 0;

  const pending = coordinator.requestMusicFocus();
  expect(coordinator.getOwner()).toBe("video");
  expect(order).toEqual(["pause-video:start"]);

  releasePause();
  await pending;
  expect(coordinator.getOwner()).toBe("music");
  expect(coordinator.hasAliveMusicSession()).toBe(true);
  expect(order).toEqual(["pause-video:start", "pause-video:done", "focus:music"]);
  expect(events).toEqual(["music"]);
});

test("releaseMusicFocus clears focus only when music owns it and never during video", async () => {
  const events: MediaFocusOwner[] = [];
  const coordinator = new MediaFocusCoordinator({
    pauseMusic: () => true,
    onFocusChanged: (owner) => events.push(owner),
  });

  coordinator.requestMusicFocus();
  coordinator.releaseMusicFocus();
  expect(coordinator.getOwner()).toBe("none");
  expect(coordinator.hasAliveMusicSession()).toBe(false);
  expect(events).toEqual(["music", "none"]);

  // Releasing again does not emit a duplicate focus change.
  coordinator.releaseMusicFocus();
  expect(events).toEqual(["music", "none"]);

  // While video holds focus, releasing music leaves video as owner.
  coordinator.requestMusicFocus();
  await coordinator.acquireVideoFocus();
  coordinator.releaseMusicFocus();
  expect(coordinator.getOwner()).toBe("video");
  expect(coordinator.hasAliveMusicSession()).toBe(false);
  expect(events).toEqual(["music", "none", "music", "video"]);
});
