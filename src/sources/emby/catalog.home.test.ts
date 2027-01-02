import { expect, test } from "nsh/test";
import type { FetchLike } from "../../lib/mediabrowser/client";
import type { MediaLibraryView } from "../../lib/mediabrowser/types";
import {
  openMediaBrowserCatalog,
  readCatalogHomeErrors,
  type MediaBrowserHomeResult,
} from "./catalog";

const SESSION = {
  kind: "emby" as const,
  url: "http://10.0.0.1:8096",
  userId: "u1",
  token: "tok",
  deviceId: "dev",
  deviceName: "Arch",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const VIEWS: MediaLibraryView[] = [
  { Id: "v-broken", Name: "Broken Shelf", CollectionType: "movies" },
  { Id: "v-empty", Name: "Empty Shelf", CollectionType: "movies" },
];

test("Emby home isolates column and shelf failures while distinguishing failures from real empty lists", async () => {
  const fetcher: FetchLike = async (url) => {
    const href = String(url);
    if (href.includes("/Items/Resume")) return new Response("", { status: 500 });
    if (href.includes("/Shows/NextUp")) return jsonResponse({ Items: [] });
    if (href.includes("/Items/Latest")) {
      if (href.includes("ParentId=v-broken")) return new Response("", { status: 500 });
      if (href.includes("ParentId=v-empty")) return jsonResponse([]);
      return jsonResponse([{ Id: "m-1", Name: "Latest Movie", Type: "Movie" }]);
    }
    return jsonResponse([]);
  };

  const catalog = openMediaBrowserCatalog("emby", SESSION, undefined, fetcher);
  const result = (await catalog.home(VIEWS)) as MediaBrowserHomeResult;
  const errors = readCatalogHomeErrors(result);

  expect(result.resume).toEqual([]);
  expect(result.nextUp).toEqual([]);
  expect(result.latest.map((item) => item.Id)).toEqual(["m-1"]);
  expect(result.shelves).toEqual([]);
  expect(errors?.resume).toBeTruthy();
  expect(errors?.latest).toBeUndefined();
  expect(errors?.nextUp).toBeUndefined();
  expect(errors?.shelves["v-broken"]).toBeTruthy();
  expect(errors?.shelves["v-empty"]).toBeUndefined();
});

test("Emby home treats 401/403 authentication failure as an account-level error", async () => {
  const fetcher: FetchLike = async (url) => {
    const href = String(url);
    if (href.includes("/Items/Resume")) return new Response("", { status: 401 });
    if (href.includes("/Shows/NextUp")) return jsonResponse({ Items: [] });
    if (href.includes("/Items/Latest")) return jsonResponse([]);
    return jsonResponse([]);
  };
  const catalog = openMediaBrowserCatalog("emby", SESSION, undefined, fetcher);
  let failed = false;
  try {
    await catalog.home(VIEWS);
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
});
