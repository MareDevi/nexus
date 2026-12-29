import { expect, test } from "nsh/test";
import {
  beginRecoveryAttempt,
  createInitialRecoveryState,
  decideNextRecoveryAction,
  observeRecoveryFeedback,
  resetRecoveryState,
  type RecoverySnapshot,
} from "./recovery";

function makeSnapshot(overrides: Partial<RecoverySnapshot> = {}): RecoverySnapshot {
  return {
    diagnosticId: 7,
    targetLoadGeneration: 2,
    positionSeconds: 120,
    paused: false,
    audioId: 1,
    subId: "no",
    triedCurrentRetry: false,
    triedBackupRoute: false,
    triedLinkRefresh: false,
    ...overrides,
  };
}

test("decideNextRecoveryAction enforces at most 1 same-route retry, 1 backup route switch, then fails", () => {
  const caps = {
    hasBackupRoute: true,
    isTemporaryLinkExpired: false,
    accountAlive: true,
  };

  let state = createInitialRecoveryState();
  expect(decideNextRecoveryAction(state, caps)).toEqual({ action: "retry-current" });

  state = beginRecoveryAttempt(state, "retrying-current", makeSnapshot({ targetLoadGeneration: 2 }));
  expect(state.phase).toBe("retrying-current");
  expect(state.snapshot?.triedCurrentRetry).toBe(true);
  expect(state.snapshot?.triedBackupRoute).toBe(false);

  expect(decideNextRecoveryAction(state, caps)).toEqual({ action: "switch-backup" });

  state = beginRecoveryAttempt(
    state,
    "switching-backup",
    makeSnapshot({ targetLoadGeneration: 3, routeName: "Backup Route" }),
  );
  expect(state.phase).toBe("switching-backup");
  expect(state.snapshot?.triedCurrentRetry).toBe(true);
  expect(state.snapshot?.triedBackupRoute).toBe(true);

  expect(decideNextRecoveryAction(state, caps)).toEqual({ action: "fail" });
});

test("playing recovery requires matching (diagnosticId, loadGeneration) and actual progress or playing=true", () => {
  const initial = beginRecoveryAttempt(
    createInitialRecoveryState(),
    "retrying-current",
    makeSnapshot({ diagnosticId: 11, targetLoadGeneration: 3, positionSeconds: 200, paused: false }),
  );

  // Wrong diagnosticId is ignored
  const wrongDiag = observeRecoveryFeedback(initial, {
    diagnosticId: 10,
    loadGeneration: 3,
    position: 201,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: true,
  });
  expect(wrongDiag.confirmed).toBe(false);
  expect(wrongDiag.nextState).toBe(initial);

  // Older loadGeneration is ignored
  const staleGen = observeRecoveryFeedback(initial, {
    diagnosticId: 11,
    loadGeneration: 2,
    position: 201,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: true,
  });
  expect(staleGen.confirmed).toBe(false);
  expect(staleGen.nextState).toBe(initial);

  // Buffering=true does not confirm or set baseline
  const stillBuffering = observeRecoveryFeedback(initial, {
    diagnosticId: 11,
    loadGeneration: 3,
    position: 200,
    duration: 1400,
    paused: false,
    buffering: true,
    playing: false,
  });
  expect(stillBuffering.confirmed).toBe(false);
  expect(stillBuffering.nextState.snapshot?.baselinePosition).toBeUndefined();

  // First non-buffering sample without playing=true records baselinePosition but does NOT confirm
  const firstSample = observeRecoveryFeedback(stillBuffering.nextState, {
    diagnosticId: 11,
    loadGeneration: 3,
    position: 200.0,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: false,
  });
  expect(firstSample.confirmed).toBe(false);
  expect(firstSample.nextState.phase).toBe("retrying-current");
  expect(firstSample.nextState.snapshot?.baselinePosition).toBe(200.0);

  // Same position without progress still does NOT confirm
  const noProgress = observeRecoveryFeedback(firstSample.nextState, {
    diagnosticId: 11,
    loadGeneration: 3,
    position: 200.02,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: false,
  });
  expect(noProgress.confirmed).toBe(false);

  // Real progress (> baseline + 0.05s) confirms
  const progressed = observeRecoveryFeedback(noProgress.nextState, {
    diagnosticId: 11,
    loadGeneration: 3,
    position: 200.2,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: false,
  });
  expect(progressed.confirmed).toBe(true);
  expect(progressed.nextState.phase).toBe("confirmed");

  // Alternatively, playing=true on matching generation confirms immediately
  const immediatePlay = observeRecoveryFeedback(initial, {
    diagnosticId: 11,
    loadGeneration: 3,
    position: 200.0,
    duration: 1400,
    paused: false,
    buffering: false,
    playing: true,
  });
  expect(immediatePlay.confirmed).toBe(true);
  expect(immediatePlay.nextState.phase).toBe("confirmed");
});

test("paused recovery stays paused and confirms on matching position feedback without unpausing", () => {
  const pausedAttempt = beginRecoveryAttempt(
    createInitialRecoveryState(),
    "switching-backup",
    makeSnapshot({
      diagnosticId: 9,
      targetLoadGeneration: 4,
      positionSeconds: 310,
      paused: true,
      routeName: "Route B",
    }),
  );

  // Still buffering -> not confirmed
  expect(
    observeRecoveryFeedback(pausedAttempt, {
      diagnosticId: 9,
      loadGeneration: 4,
      position: 310,
      duration: 1400,
      paused: true,
      buffering: true,
      playing: false,
    }).confirmed,
  ).toBe(false);

  // Position far from snapshot (> 2.5s) -> not confirmed
  expect(
    observeRecoveryFeedback(pausedAttempt, {
      diagnosticId: 9,
      loadGeneration: 4,
      position: 0,
      duration: 1400,
      paused: true,
      buffering: false,
      playing: false,
    }).confirmed,
  ).toBe(false);

  // Matching paused position within tolerance and duration > 0 -> confirmed while staying paused
  const confirmed = observeRecoveryFeedback(pausedAttempt, {
    diagnosticId: 9,
    loadGeneration: 4,
    position: 311.2,
    duration: 1400,
    paused: true,
    buffering: false,
    playing: false,
  });
  expect(confirmed.confirmed).toBe(true);
  expect(confirmed.nextState.phase).toBe("confirmed");
  expect(confirmed.nextState.snapshot?.paused).toBe(true);
});

test("temporary link 403/410 triggers single refresh-link when alive and aborts when logged out", () => {
  const expiredAlive = {
    hasBackupRoute: true,
    isTemporaryLinkExpired: true,
    accountAlive: true,
  };

  let state = createInitialRecoveryState();
  expect(decideNextRecoveryAction(state, expiredAlive)).toEqual({ action: "refresh-link" });

  state = beginRecoveryAttempt(state, "refreshing-link", makeSnapshot({ targetLoadGeneration: 2 }));
  expect(state.snapshot?.triedLinkRefresh).toBe(true);

  // Does not refresh a second time; escalates to retry-current
  expect(decideNextRecoveryAction(state, expiredAlive)).toEqual({ action: "retry-current" });

  // Account logged out immediately aborts
  expect(
    decideNextRecoveryAction(state, {
      hasBackupRoute: true,
      isTemporaryLinkExpired: true,
      accountAlive: false,
    }),
  ).toEqual({ action: "abort", reason: "account-logged-out" });

  // Resetting returns to idle
  const reset = resetRecoveryState();
  expect(reset).toEqual({ phase: "idle", snapshot: null });
});
