import { Diagnostics } from "nexus-native";

export type LogModule =
  | "app"
  | "auth"
  | "http"
  | "library"
  | "cache"
  | "playback"
  | "mpv"
  | "progress"
  | "trackers"
  | "shaders"
  | "rife"
  | "danmaku"
  | "js";

export type LogLevel = "debug" | "info" | "warn" | "error" | "recovered";

export interface LogOptions {
  code?: string;
  sid?: number;
  err?: unknown;
  error?: string;
  location?: string;
  stack?: string;
  context?: Record<string, unknown>;
  http?: number;
  ms?: number;
  request?: number;
  count?: number;
  position?: number;
  confirmed?: number;
  sinceAckMs?: number;
}

export interface LogSink {
  record(json: string): boolean;
}

let activeSink: LogSink = Diagnostics;

export function setLogSinkForTest(sink: LogSink | null): void {
  activeSink = sink ?? Diagnostics;
}

export function extractSourceLocation(stack?: string): string | undefined {
  if (!stack) return undefined;
  const lines = stack.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.includes("src/lib/logger.ts")) continue;
    // Match paths like /path/to/src/foo/bar.ts:42:10 or (src/foo.tsx:18:5) or App.tsx:99:3
    const match = line.match(/((?:src\/[\w./-]+|App\.tsx):\d+)(?::\d+)?/);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function extractErrorInfo(err: unknown): {
  error?: string;
  stack?: string;
  location?: string;
} {
  if (err == null) return {};
  if (err instanceof Error) {
    const parts: string[] = [];
    if (err.name && err.name !== "Error") {
      parts.push(`${err.name}: ${err.message}`);
    } else if (err.message) {
      parts.push(err.message);
    }
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      parts.push(`caused by ${cause.message}`);
    } else if (typeof cause === "string" && cause.trim()) {
      parts.push(`caused by ${cause.trim()}`);
    }
    const stack = typeof err.stack === "string" ? err.stack : undefined;
    return {
      error: parts.join(" — ") || String(err),
      stack,
      location: extractSourceLocation(stack),
    };
  }
  if (typeof err === "string") {
    return { error: err };
  }
  try {
    return { error: JSON.stringify(err) };
  } catch {
    return { error: String(err) };
  }
}

function captureCallerLocation(): string | undefined {
  try {
    const probe = new Error();
    return extractSourceLocation(probe.stack);
  } catch {
    return undefined;
  }
}

export function emitLog(
  module: LogModule,
  level: LogLevel,
  message: string,
  opts: LogOptions = {},
): boolean {
  const errInfo = extractErrorInfo(opts.err);
  const error = opts.error ?? errInfo.error;
  const stack = opts.stack ?? errInfo.stack;
  const location =
    opts.location ??
    errInfo.location ??
    (level === "error" || level === "warn" ? captureCallerLocation() : undefined);

  const payload: Record<string, unknown> = {
    module,
    level,
    message: message.length > 1024 ? `${message.slice(0, 1021)}…` : message,
    sid: opts.sid ?? 0,
  };
  if (opts.code) payload.code = opts.code;
  if (error) payload.error = error.length > 2048 ? `${error.slice(0, 2045)}…` : error;
  if (location) payload.location = location.length > 256 ? `${location.slice(0, 253)}…` : location;
  if (stack) payload.stack = stack.length > 4096 ? `${stack.slice(0, 4093)}…` : stack;
  if (opts.context && Object.keys(opts.context).length > 0) payload.context = opts.context;
  if (typeof opts.http === "number" && opts.http >= 100 && opts.http <= 599) payload.http = opts.http;
  if (typeof opts.ms === "number" && Number.isFinite(opts.ms)) payload.ms = Math.max(0, Math.round(opts.ms));
  if (typeof opts.request === "number") payload.request = opts.request;
  if (typeof opts.count === "number") payload.count = opts.count;
  if (typeof opts.position === "number") payload.position = opts.position;
  if (typeof opts.confirmed === "number") payload.confirmed = opts.confirmed;
  if (typeof opts.sinceAckMs === "number") payload.sinceAckMs = opts.sinceAckMs;

  try {
    return activeSink.record(JSON.stringify(payload));
  } catch {
    return false;
  }
}

export const logger = {
  debug(module: LogModule, message: string, opts?: LogOptions): boolean {
    return emitLog(module, "debug", message, opts);
  },
  info(module: LogModule, message: string, opts?: LogOptions): boolean {
    return emitLog(module, "info", message, opts);
  },
  warn(module: LogModule, message: string, opts?: LogOptions): boolean {
    return emitLog(module, "warn", message, opts);
  },
  error(module: LogModule, message: string, opts?: LogOptions): boolean {
    return emitLog(module, "error", message, opts);
  },
  recovered(module: LogModule, message: string, opts?: LogOptions): boolean {
    return emitLog(module, "recovered", message, opts);
  },
};

let globalCaptureInstalled = false;

export function installGlobalErrorCapture(): void {
  if (globalCaptureInstalled) return;
  globalCaptureInstalled = true;
  const g = globalThis as unknown as {
    addEventListener?: (type: string, listener: (ev: Record<string, unknown>) => void) => void;
  };
  if (typeof g.addEventListener !== "function") return;
  try {
    g.addEventListener("error", (ev) => {
      const err = ev.error ?? ev.message ?? "Uncaught error";
      const file = typeof ev.filename === "string" ? ev.filename : undefined;
      const line = typeof ev.lineno === "number" ? ev.lineno : undefined;
      const location = file && line ? `${file}:${line}` : undefined;
      logger.error("js", "未捕获的 JS 异常", {
        code: "js.uncaught_error",
        err,
        location,
      });
    });
    g.addEventListener("unhandledrejection", (ev) => {
      logger.error("js", "未处理的 Promise 拒绝", {
        code: "js.unhandled_rejection",
        err: ev.reason ?? "Unhandled promise rejection",
      });
    });
  } catch {
    // Ignore hosts without EventTarget global listeners.
  }
}
