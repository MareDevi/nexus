import { describe, expect, test } from "nsh/test";
import { extractErrorInfo, extractSourceLocation, logger, setLogSinkForTest } from "./logger";
import { createLoggedFetch } from "./http";

describe("logger", () => {
  test("extracts error message, cause, and source location from stack traces", () => {
    const err = new TypeError("Cannot read property 'Id' of undefined");
    err.stack = [
      "TypeError: Cannot read property 'Id' of undefined",
      "    at emitLog (/home/dev/nexus/src/lib/logger.ts:99:5)",
      "    at loadMediaDetail (/home/dev/nexus/src/features/media/store.ts:435:12)",
      "    at App (/home/dev/nexus/App.tsx:120:4)",
    ].join("\n");

    const info = extractErrorInfo(err);
    expect(info.error).toBe("TypeError: Cannot read property 'Id' of undefined");
    expect(info.location).toBe("src/features/media/store.ts:435");
    expect(extractSourceLocation(err.stack)).toBe("src/features/media/store.ts:435");
  });

  test("emits structured JSON payloads for error logs", () => {
    const captured: string[] = [];
    setLogSinkForTest({
      record(json: string) {
        captured.push(json);
        return true;
      },
    });
    try {
      const ok = logger.error("trackers", "Bangumi 同步失败", {
        code: "trackers.sync_failed",
        http: 401,
        ms: 128,
        err: new Error("Token expired"),
        context: { tracker: "bangumi", remoteId: "400602" },
      });
      expect(ok).toBe(true);
      expect(captured.length).toBe(1);
      const parsed = JSON.parse(captured[0]);
      expect(parsed.module).toBe("trackers");
      expect(parsed.level).toBe("error");
      expect(parsed.message).toBe("Bangumi 同步失败");
      expect(parsed.error).toBe("Token expired");
      expect(parsed.http).toBe(401);
      expect(parsed.ms).toBe(128);
      expect(parsed.context.tracker).toBe("bangumi");
    } finally {
      setLogSinkForTest(null);
    }
  });

  test("logs HTTP 5xx/4xx and network failures in createLoggedFetch without logging 200", async () => {
    const captured: string[] = [];
    setLogSinkForTest({
      record(json: string) {
        captured.push(json);
        return true;
      },
    });
    try {
      const okFetch = createLoggedFetch(async () => new Response("ok", { status: 200 }));
      const resOk = await okFetch("https://nas.local/System/Info/Public");
      expect(resOk.status).toBe(200);
      expect(captured.length).toBe(0);

      const errFetch = createLoggedFetch(
        async () => new Response("Service Unavailable", { status: 503, statusText: "Service Unavailable" }),
      );
      const resErr = await errFetch("https://nas.local/Sessions/Playing/Stopped?api_key=secret123", {
        method: "POST",
      });
      expect(resErr.status).toBe(503);
      expect(captured.length).toBe(1);
      const parsed = JSON.parse(captured[0]);
      expect(parsed.module).toBe("http");
      expect(parsed.level).toBe("error");
      expect(parsed.http).toBe(503);
      expect(parsed.context.path).toBe("https://nas.local/Sessions/Playing/Stopped");
      expect(parsed.error).toBe("Service Unavailable");

      const netFetch = createLoggedFetch(async () => {
        throw new Error("ECONNREFUSED");
      });
      let threw = false;
      try {
        await netFetch("https://nas.local/Items");
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(captured.length).toBe(2);
      const netParsed = JSON.parse(captured[1]);
      expect(netParsed.code).toBe("http.network_error");
      expect(netParsed.error).toBe("ECONNREFUSED");

      // URL object input works without throwing TypeError, and AbortError is not logged as error
      const abortFetch = createLoggedFetch(async () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }) as unknown as (i: URL) => Promise<Response>;
      let aborted = false;
      try {
        await abortFetch(new URL("https://nas.local/Items?api_key=secret"));
      } catch {
        aborted = true;
      }
      expect(aborted).toBe(true);
      expect(captured.length).toBe(2);
    } finally {
      setLogSinkForTest(null);
    }
  });
});
