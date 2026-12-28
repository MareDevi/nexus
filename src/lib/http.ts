import { logger } from "./logger";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type AnyFetchInput = string | URL | Request;

function extractRawUrl(input: AnyFetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
    return input.url;
  }
  return String(input);
}

function safeUrlPath(input: AnyFetchInput): string {
  const raw = extractRawUrl(input);
  try {
    const parsed = URL.parse(raw);
    if (parsed) return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // fall through
  }
  const q = raw.indexOf("?");
  const noQuery = q >= 0 ? raw.slice(0, q) : raw;
  return noQuery.replace(/(:\/\/)[^/@]+@/g, "$1<redacted>@");
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createLoggedFetch(base: FetchLike = fetch): FetchLike {
  return async (input: AnyFetchInput, init?: RequestInit): Promise<Response> => {
    const methodFromInput =
      typeof input === "object" && input && "method" in input && typeof input.method === "string"
        ? input.method
        : undefined;
    const method = (init?.method ?? methodFromInput ?? "GET").toUpperCase();
    const path = safeUrlPath(input);
    const start = Date.now();
    try {
      const response = await (base as (i: AnyFetchInput, init?: RequestInit) => Promise<Response>)(
        input,
        init,
      );
      if (!response.ok) {
        const ms = Math.max(0, Date.now() - start);
        let detail = response.statusText || `HTTP ${response.status}`;
        try {
          const contentLen = Number(response.headers?.get?.("content-length") ?? 0);
          if (typeof response.clone === "function" && (!contentLen || contentLen <= 65536)) {
            const snippet = (await response.clone().text()).trim().slice(0, 300);
            if (snippet) detail = snippet;
          }
        } catch {
          // ignore body read errors
        }
        const level = response.status >= 500 ? "error" : "warn";
        logger[level]("http", `${method} ${path} 返回 HTTP ${response.status}`, {
          code: "http.response_error",
          http: response.status,
          ms,
          error: detail,
          context: { method, path, status: response.status },
        });
      }
      return response;
    } catch (err) {
      if (!isAbortError(err)) {
        const ms = Math.max(0, Date.now() - start);
        logger.error("http", `${method} ${path} 网络请求失败`, {
          code: "http.network_error",
          ms,
          err,
          context: { method, path },
        });
      }
      throw err;
    }
  };
}

let fetchLoggingInstalled = false;

export function installGlobalFetchLogging(): void {
  if (fetchLoggingInstalled || typeof globalThis.fetch !== "function") return;
  fetchLoggingInstalled = true;
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = createLoggedFetch(original as FetchLike) as typeof fetch;
}
