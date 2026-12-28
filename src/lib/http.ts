import { logger } from "./logger";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function safeUrlPath(input: string): string {
  try {
    const parsed = URL.parse(input);
    if (parsed) return `${parsed.origin}${parsed.pathname}`;
  } catch {
    // fall through
  }
  const q = input.indexOf("?");
  return q >= 0 ? input.slice(0, q) : input;
}

export function createLoggedFetch(base: FetchLike = fetch): FetchLike {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const path = safeUrlPath(input);
    const start = Date.now();
    try {
      const response = await base(input, init);
      if (!response.ok) {
        const ms = Math.max(0, Date.now() - start);
        let detail = response.statusText || `HTTP ${response.status}`;
        try {
          if (typeof response.clone === "function") {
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
      const ms = Math.max(0, Date.now() - start);
      logger.error("http", `${method} ${path} 网络请求失败`, {
        code: "http.network_error",
        ms,
        err,
        context: { method, path },
      });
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
