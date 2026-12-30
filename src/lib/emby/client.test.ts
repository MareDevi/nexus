import { appInfo } from "nsh";
import { t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import {
  authenticateByName,
  buildEmbyAuthHeader,
  composeServerUrl,
  fetchUserViews,
  normalizeServerUrl,
  parseDiscoveredServers,
  parseServerAddressInput,
  pingEmbyServer,
  type FetchLike,
} from "./client";

test("parseServerAddressInput splits pasted URLs into protocol, host/path, and port", () => {
  expect(parseServerAddressInput("https://emby.example.net:8920/media/")).toEqual({
    protocol: "https://",
    host: "emby.example.net/media",
    port: "8920",
  });
  expect(parseServerAddressInput("192.168.1.8:8096")).toEqual({
    protocol: undefined,
    host: "192.168.1.8",
    port: "8096",
  });
  expect(parseServerAddressInput("http://192.168.1.8")).toEqual({
    protocol: "http://",
    host: "192.168.1.8",
    port: undefined,
  });
});

test("composeServerUrl combines protocol, host, subpath, and optional port cleanly", () => {
  expect(composeServerUrl("http://", "192.168.1.8", "8096")).toBe("http://192.168.1.8:8096");
  expect(composeServerUrl("https://", "emby.example.net/emby", "443")).toBe(
    "https://emby.example.net/emby",
  );
  expect(composeServerUrl("https://", "emby.example.net/sub", "8920")).toBe(
    "https://emby.example.net:8920/sub",
  );
  expect(() => composeServerUrl("http://", "192.168.1.8", "abc")).toThrow(t("emby.invalidPort"));
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("normalizeServerUrl trims whitespace, strips trailing slash, and defaults http", () => {
  expect(normalizeServerUrl("192.168.1.8:8096/")).toBe("http://192.168.1.8:8096");
  expect(normalizeServerUrl("  https://emby.example.net/media/// ")).toBe(
    "https://emby.example.net/media",
  );
  expect(() => normalizeServerUrl("   ")).toThrow(t("emby.addressRequired"));
});

test("buildEmbyAuthHeader includes dynamic device name, app version, and optional token", () => {
  const expectedVersion = appInfo().version?.trim().replace(/"/g, "") || "1.0.0";
  expect(buildEmbyAuthHeader("dev-01", "maredevi-arch")).toBe(
    `MediaBrowser Client="Nexus", Device="maredevi-arch", DeviceId="dev-01", Version="${expectedVersion}"`,
  );
  expect(buildEmbyAuthHeader("dev-01", "maredevi-arch", "secret-tok")).toBe(
    `MediaBrowser Client="Nexus", Device="maredevi-arch", DeviceId="dev-01", Version="${expectedVersion}", Token="secret-tok"`,
  );
});

test("parseDiscoveredServers deduplicates by server Id and skips invalid entries", () => {
  const raw = JSON.stringify([
    { Id: "srv-1", Name: "Home NAS", Address: "http://192.168.1.8:8096/" },
    { Id: "srv-1", Name: "Home NAS Duplicate", Address: "http://192.168.1.8:8096" },
    { Id: "", Name: "Missing Id", Address: "http://192.168.1.9:8096" },
    { Id: "srv-2", Name: "Studio", Address: "http://192.168.1.10:8096" },
  ]);
  expect(parseDiscoveredServers(raw)).toEqual([
    { id: "srv-1", name: "Home NAS", address: "http://192.168.1.8:8096" },
    { id: "srv-2", name: "Studio", address: "http://192.168.1.10:8096" },
  ]);
  expect(parseDiscoveredServers("not json")).toEqual([]);
});

test("pingEmbyServer and authenticateByName handle success and 401 errors", async () => {
  const calls: string[] = [];
  const fakeFetch: FetchLike = async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/emby/System/Info/Public")) {
      return jsonResponse({ Id: "srv-1", ServerName: "Home NAS", Version: "4.8.10" });
    }
    if (url.endsWith("/emby/Users/AuthenticateByName")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { Username?: string; Pw?: string };
      if (body.Pw !== "correct") {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }
      return jsonResponse({
        AccessToken: "tok-abc",
        ServerId: "srv-1",
        User: { Id: "user-1", Name: body.Username },
      });
    }
    if (url.endsWith("/emby/Users/user-1/Views")) {
      return jsonResponse({
        Items: [
          { Id: "lib-1", Name: "电影", CollectionType: "movies" },
          { Id: "lib-2", Name: "番剧", CollectionType: "tvshows" },
        ],
      });
    }
    return jsonResponse({}, 404);
  };

  const ping = await pingEmbyServer("192.168.1.8:8096", fakeFetch);
  expect(ping.info.ServerName).toBe("Home NAS");

  let errMsg = "";
  try {
    await authenticateByName(
      "192.168.1.8:8096",
      "maredevi",
      "wrong",
      "dev-1",
      "maredevi-arch",
      fakeFetch,
    );
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e);
  }
  expect(errMsg).toContain(t("emby.badCredentials"));

  const auth = await authenticateByName(
    "192.168.1.8:8096",
    "maredevi",
    "correct",
    "dev-1",
    "maredevi-arch",
    fakeFetch,
  );
  expect(auth.AccessToken).toBe("tok-abc");

  const views = await fetchUserViews(
    "192.168.1.8:8096",
    "user-1",
    "tok-abc",
    "dev-1",
    "maredevi-arch",
    fakeFetch,
  );
  expect(views.map((v) => v.Name)).toEqual(["电影", "番剧"]);
  expect(calls.length).toBe(4);
});
