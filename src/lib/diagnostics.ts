import { Diagnostics } from "nexus-native";

// No free text or network objects cross this boundary. Rust checks the schema again.
export type EventCode =
  | "app.start"
  | "auth.connect" | "auth.ready" | "auth.failed"
  | "library.search_start"
  | "library.search_ready"
  | "library.search_failed"
  | "library.search_stale"
  | "library.search_cancelled"
  | "library.detail_start"
  | "library.detail_ready"
  | "library.detail_failed"
  | "library.detail_stale"
  | "cache.memory" | "cache.disk" | "library.refresh" | "library.failed"
  | "playback.prepare" | "playback.info" | "playback.fallback" | "playback.failed"
  | "progress.start" | "progress.start_failed" | "progress.saved" | "progress.failed"
  | "progress.recovered" | "progress.stopped" | "progress.stop_failed";

export interface Measurements {
  http?: number;
  ms?: number;
  request?: number;
  count?: number;
  position?: number;
  confirmed?: number;
  sinceAckMs?: number;
}

let session = 0;
export function nextSession(): number {
  return ++session;
}

export function record(code: EventCode, sid: number, fields: Measurements = {}): void {
  try {
    Diagnostics.record(JSON.stringify({ code, sid, ...fields }));
  } catch {
    // A missing native module during a host restart must never break playback.
  }
}

export async function traceConnection<T>(connect: () => Promise<T>): Promise<T> {
  const sid = nextSession();
  const start = Date.now();
  record("auth.connect", sid);
  try {
    const result = await connect();
    record(result ? "auth.ready" : "auth.failed", sid, { ms: Date.now() - start });
    return result;
  } catch (err) {
    record("auth.failed", sid, { ms: Date.now() - start });
    throw err;
  }
}
