import type { MpvStateEvent } from "./MpvSurface";

export type RecoveryPhase =
  | "idle"
  | "retrying-current"
  | "switching-backup"
  | "refreshing-link"
  | "confirmed"
  | "failed";

export type ActiveRecoveryPhase =
  | "retrying-current"
  | "switching-backup"
  | "refreshing-link";

export interface RecoverySnapshot {
  diagnosticId: number;
  targetLoadGeneration: number;
  positionSeconds: number;
  paused: boolean;
  audioId: number | null;
  subId: string;
  routeName?: string;
  baselinePosition?: number;
  triedCurrentRetry: boolean;
  triedBackupRoute: boolean;
  triedLinkRefresh: boolean;
}

export interface RecoveryState {
  phase: RecoveryPhase;
  snapshot: RecoverySnapshot | null;
}

export interface RecoveryCapabilities {
  hasBackupRoute: boolean;
  isTemporaryLinkExpired: boolean;
  accountAlive: boolean;
}

export type RecoveryAction =
  | { action: "abort"; reason: "account-logged-out" }
  | { action: "refresh-link" }
  | { action: "retry-current" }
  | { action: "switch-backup" }
  | { action: "fail" };

export type RecoveryFeedbackEvent = Pick<
  MpvStateEvent,
  | "diagnosticId"
  | "loadGeneration"
  | "position"
  | "duration"
  | "paused"
  | "buffering"
  | "playing"
>;

const PAUSED_POSITION_TOLERANCE_SECONDS = 2.5;
const PLAYING_PROGRESS_EPSILON_SECONDS = 0.05;

export function isActiveRecoveryPhase(
  phase: RecoveryPhase,
): phase is ActiveRecoveryPhase {
  return (
    phase === "retrying-current" ||
    phase === "switching-backup" ||
    phase === "refreshing-link"
  );
}

export function createInitialRecoveryState(): RecoveryState {
  return { phase: "idle", snapshot: null };
}

export function resetRecoveryState(): RecoveryState {
  return createInitialRecoveryState();
}

export function decideNextRecoveryAction(
  state: RecoveryState,
  capabilities: RecoveryCapabilities,
): RecoveryAction {
  if (!capabilities.accountAlive) {
    return { action: "abort", reason: "account-logged-out" };
  }
  const snap = state.phase === "confirmed" ? null : state.snapshot;
  if (capabilities.isTemporaryLinkExpired && !snap?.triedLinkRefresh) {
    return { action: "refresh-link" };
  }
  if (!snap?.triedCurrentRetry) {
    return { action: "retry-current" };
  }
  if (capabilities.hasBackupRoute && !snap?.triedBackupRoute) {
    return { action: "switch-backup" };
  }
  return { action: "fail" };
}

export function beginRecoveryAttempt(
  state: RecoveryState,
  phase: ActiveRecoveryPhase,
  snapshot: RecoverySnapshot,
): RecoveryState {
  const carry = isActiveRecoveryPhase(state.phase) ? state.snapshot : null;
  const frozenSnapshot: RecoverySnapshot = Object.freeze({
    ...snapshot,
    baselinePosition: snapshot.baselinePosition,
    triedCurrentRetry: Boolean(
      carry?.triedCurrentRetry ||
        snapshot.triedCurrentRetry ||
        phase === "retrying-current",
    ),
    triedBackupRoute: Boolean(
      carry?.triedBackupRoute ||
        snapshot.triedBackupRoute ||
        phase === "switching-backup",
    ),
    triedLinkRefresh: Boolean(
      carry?.triedLinkRefresh ||
        snapshot.triedLinkRefresh ||
        phase === "refreshing-link",
    ),
  });
  return {
    phase,
    snapshot: frozenSnapshot,
  };
}

export function failRecoveryAttempt(state: RecoveryState): RecoveryState {
  return {
    phase: "failed",
    snapshot: state.snapshot,
  };
}

export function observeRecoveryFeedback(
  state: RecoveryState,
  ev: RecoveryFeedbackEvent,
): { nextState: RecoveryState; confirmed: boolean } {
  if (!isActiveRecoveryPhase(state.phase) || !state.snapshot) {
    return { nextState: state, confirmed: false };
  }
  const snap = state.snapshot;
  if (
    ev.diagnosticId !== snap.diagnosticId ||
    ev.loadGeneration !== snap.targetLoadGeneration
  ) {
    return { nextState: state, confirmed: false };
  }

  if (snap.paused) {
    const withinTolerance =
      Math.abs(ev.position - snap.positionSeconds) <=
      PAUSED_POSITION_TOLERANCE_SECONDS;
    if (ev.paused && ev.duration > 0 && !ev.buffering && withinTolerance) {
      return {
        nextState: { phase: "confirmed", snapshot: snap },
        confirmed: true,
      };
    }
    return { nextState: state, confirmed: false };
  }

  if (ev.buffering || ev.paused) {
    return { nextState: state, confirmed: false };
  }

  const advanced =
    snap.baselinePosition !== undefined &&
    ev.position > snap.baselinePosition + PLAYING_PROGRESS_EPSILON_SECONDS;
  if (ev.playing === true || advanced) {
    return {
      nextState: { phase: "confirmed", snapshot: snap },
      confirmed: true,
    };
  }

  if (snap.baselinePosition === undefined) {
    return {
      nextState: {
        phase: state.phase,
        snapshot: Object.freeze({
          ...snap,
          baselinePosition: ev.position,
        }),
      },
      confirmed: false,
    };
  }

  return { nextState: state, confirmed: false };
}
