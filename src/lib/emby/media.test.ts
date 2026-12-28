import { expect, test } from "nsh/test";
import type { FetchLike } from "./client";
import {
  buildEmbyImageUrl,
  buildImageUrl,
  fetchLatestItems,
  fetchLibraryItems,
  fetchNextUpItems,
  formatBitrateMbps,
  formatFileSizeBytes,
  formatPositionTicks,
  formatRuntimeTicks,
  resolveLogoImageUrl,
  searchEmbyItems,
  setItemFavorite,
  type EmbySessionAuth,
} from "./media";
import { toMediaCard } from "../../sources/emby/catalog";
import { toJellyfinMediaCard } from "../../sources/jellyfin/catalog";

const SESSION: EmbySessionAuth = {
  url: "http://192.168.1.8:8096/",
  userId: "user-1",
  token: "tok-123",
  deviceId: "dev-1",
  deviceName: "maredevi-arch",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("formatters convert Emby ticks, bytes, and bitrate cleanly", () => {
  expect(formatRuntimeTicks(99_600_000_000)).toBe("2h 46m");
  expect(formatRuntimeTicks(28_800_000_000)).toBe("48m");
  expect(formatPositionTicks(44_680_000_000)).toBe("01:14:28");
  expect(formatPositionTicks(1_250_000_000)).toBe("02:05");
  expect(formatFileSizeBytes(87_187_835_289)).toBe("81.2 GB");
  expect(formatBitrateMbps(68_400_000)).toBe("68.4 Mbps");
});

test("buildEmbyImageUrl constructs normalized image URL with tag and width", () => {
  expect(buildEmbyImageUrl("192.168.1.8:8096/", "item-42", "Primary", "abc", 480)).toBe(
    "http://192.168.1.8:8096/emby/Items/item-42/Images/Primary?maxWidth=480&quality=90&tag=abc",
  );
  expect(buildImageUrl("192.168.1.8:8096/", "item-42", "Logo", "logo-1", 800, "jellyfin")).toBe(
    "http://192.168.1.8:8096/Items/item-42/Images/Logo?maxWidth=800&quality=90&tag=logo-1",
  );
});

test("resolveLogoImageUrl and MediaCard.image('logo') prefer item Logo and fall back to ParentLogo", () => {
  const movie = {
    Id: "m-1",
    Name: "重骑士",
    Type: "Movie",
    ImageTags: { Primary: "p1", Logo: "l1" },
  };
  expect(resolveLogoImageUrl("http://192.168.1.8:8096/", movie, 800, "emby")).toBe(
    "http://192.168.1.8:8096/emby/Items/m-1/Images/Logo?maxWidth=800&quality=90&tag=l1",
  );
  expect(toMediaCard("http://192.168.1.8:8096/", movie).image("logo")).toBe(
    "http://192.168.1.8:8096/emby/Items/m-1/Images/Logo?maxWidth=800&quality=90&tag=l1",
  );

  const episode = {
    Id: "ep-9",
    Name: "第九集",
    Type: "Episode",
    ParentLogoItemId: "series-7",
    ParentLogoImageTag: "pl7",
  };
  expect(toJellyfinMediaCard("http://192.168.1.8:8096/", episode).image("logo")).toBe(
    "http://192.168.1.8:8096/Items/series-7/Images/Logo?maxWidth=800&quality=90&tag=pl7",
  );

  expect(resolveLogoImageUrl("http://192.168.1.8:8096/", { Id: "m-2" })).toBeNull();
});

test("fetchLatestItems, fetchLibraryItems, searchEmbyItems, and setItemFavorite build exact queries", async () => {
  const requested: Array<{ method: string; url: string }> = [];
  const fakeFetch: FetchLike = async (url, init) => {
    requested.push({ method: init?.method ?? "GET", url });
    if (url.includes("/Shows/NextUp")) {
      return jsonResponse({
        Items: [{ Id: "ep-1", Name: "第四集", SeriesName: "人生切割术", Type: "Episode" }],
      });
    }
    if (url.includes("/Items/Latest")) {
      return jsonResponse([{ Id: "m1", Name: "沙丘 2", Type: "Movie", ProductionYear: 2024 }]);
    }
    if (url.includes("SearchTerm=")) {
      return jsonResponse({ Items: [{ Id: "m1", Name: "沙丘 2", Type: "Movie" }] });
    }
    if (url.includes("/FavoriteItems/")) {
      return jsonResponse({});
    }
    return jsonResponse({
      Items: [{ Id: "m2", Name: "奥本海默", Type: "Movie", ProductionYear: 2023 }],
      TotalRecordCount: 418,
    });
  };

  const latest = await fetchLatestItems(SESSION, 10, "view-movies", fakeFetch);
  expect(latest[0]?.Name).toBe("沙丘 2");
  expect(requested[0]?.url).toContain("ParentId=view-movies");

  const nextUp = await fetchNextUpItems(SESSION, 8, fakeFetch);
  expect(nextUp[0]?.SeriesName).toBe("人生切割术");

  const lib = await fetchLibraryItems(
    SESSION,
    { parentId: "view-movies", sortBy: "CommunityRating", unwatchedOnly: true },
    fakeFetch,
  );
  expect(lib.totalCount).toBe(418);
  expect(requested[2]?.url).toContain("ParentId=view-movies");
  expect(requested[2]?.url).toContain("Filters=IsUnplayed");

  const found = await searchEmbyItems(SESSION, "沙丘", 10, fakeFetch);
  expect(found.length).toBe(1);

  await setItemFavorite(SESSION, "m1", true, fakeFetch);
  expect(requested[4]?.method).toBe("POST");
  await setItemFavorite(SESSION, "m1", false, fakeFetch);
  expect(requested[5]?.method).toBe("DELETE");
});
