import { Diagnostics } from "nexus-native";
import { extractErrorInfo } from "./logger";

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
  message?: string;
  error?: string;
  location?: string;
  stack?: string;
  context?: Record<string, unknown>;
}

export interface DiagnosticsSink {
  record(json: string): void;
}

let activeDiagnosticsSink: DiagnosticsSink = Diagnostics;

export function setDiagnosticsSinkForTest(sink: DiagnosticsSink | null): void {
  activeDiagnosticsSink = sink ?? Diagnostics;
}

let session = 0;
export function nextSession(): number {
  return ++session;
}

export function record(code: EventCode, sid: number, fields: Measurements = {}): void {
  try {
    activeDiagnosticsSink.record(JSON.stringify({ code, sid, ...fields }));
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
    const info = extractErrorInfo(err);
    record("auth.failed", sid, {
      ms: Date.now() - start,
      message: "服务器连接认证失败",
      error: info.error,
      location: info.location,
      stack: info.stack,
    });
    throw err;
  }
}
