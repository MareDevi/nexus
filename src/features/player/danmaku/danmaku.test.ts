import { expect, test } from "nsh/test";
import { parseAssDanmaku, parseBilibiliXmlDanmaku } from "./parser";
import {
  buildMatchFileName,
  DEFAULT_DANMAKU_API_HOST,
  getDanmakuApiHosts,
  setDanmakuApiHosts,
  fetchDanDanPlayCommentsDetailed,
  matchDanDanPlayEpisodeDetailed,
  searchDanDanPlayEpisodesDetailed,
  type DanmakuTransport,
  type NativeDanmakuEnvelope,
} from "./dandanplay";

function envelope(partial: Partial<NativeDanmakuEnvelope>): string {
  return JSON.stringify({
    ok: true,
    status: 200,
    kind: "ok",
    body: "{}",
    errorCode: null,
    message: null,
    ...partial,
  });
}

function makeTransport(overrides: Partial<DanmakuTransport> = {}): DanmakuTransport {
  return {
    matchEpisode: async () => envelope({ body: JSON.stringify({ isMatched: false, matches: [] }) }),
    searchEpisodes: async () => envelope({ body: JSON.stringify({ animes: [] }) }),
    fetchComments: async () => envelope({ body: JSON.stringify({ count: 0, comments: [] }) }),
    ...overrides,
  };
}

test("parseBilibiliXmlDanmaku parses modes, colors, entities, and sorts by timestamp", () => {
  const xml = `
    <i>
      <d p="12.5,5,25,16711680,1700000000,0,abc,1">Top &amp; Red</d>
      <d p="3.2,1,24,16777215,1700000000,0,def,2">Hello &lt;World&gt;</d>
      <d p="8.0,4,25,65280,1700000000,0,ghi,3">Bottom Green</d>
    </i>
  `;
  const parsed = parseBilibiliXmlDanmaku(xml);
  expect(parsed.length).toBe(3);
  expect(parsed[0]).toEqual({
    time: 3.2,
    mode: "scroll",
    color: 0xffffff,
    fontSize: 24,
    text: "Hello <World>",
  });
  expect(parsed[1]?.mode).toBe("bottom");
  expect(parsed[2]?.mode).toBe("top");
  expect(parsed[2]?.color).toBe(0xff0000);
  expect(parsed[2]?.text).toBe("Top & Red");
});

test("parseAssDanmaku strips style overrides and converts BGR colors to RGB", () => {
  const ass = `
[Events]
Dialogue: 0,0:01:05.50,0:01:10.00,Default,,0,0,0,,{\\an8\\c&H0000FF&}Red Top\\NLine
Dialogue: 0,0:00:10.00,0:00:15.00,Default,,0,0,0,,Normal scroll
  `;
  const parsed = parseAssDanmaku(ass);
  expect(parsed.length).toBe(2);
  expect(parsed[0]?.time).toBe(10);
  expect(parsed[0]?.mode).toBe("scroll");
  expect(parsed[1]?.time).toBe(65.5);
  expect(parsed[1]?.mode).toBe("top");
  expect(parsed[1]?.color).toBe(0xff0000);
  expect(parsed[1]?.text).toBe("Red Top Line");
});

test("match preserves isMatched=false alongside multiple candidates", async () => {
  const transport = makeTransport({
    matchEpisode: async () =>
      envelope({
        body: JSON.stringify({
          errorCode: 0,
          success: true,
          isMatched: false,
          matches: [
            { episodeId: 123, animeId: 10, animeTitle: "Frieren", episodeTitle: "Ep 1" },
            { episodeId: 456, animeId: 11, animeTitle: "Frieren OVA", episodeTitle: "Special" },
          ],
        }),
      }),
  });

  const result = await matchDanDanPlayEpisodeDetailed(
    { Id: "ep-1", Name: "The Journey's End", Type: "Episode", SeriesName: "Frieren", IndexNumber: 1 },
    1440,
    transport,
  );
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.isMatched).toBe(false);
  expect(result.data.candidates.map((c) => c.episodeId)).toEqual([123, 456]);
});

test("classifies unconfigured, auth_failed, service_error, network_error, invalid_response, and genuine empty list", async () => {
  const work = { Id: "ep-1", Name: "Ep 1", Type: "Episode" as const, SeriesName: "Frieren", IndexNumber: 1 };

  const unconfigured = await matchDanDanPlayEpisodeDetailed(
    work,
    1440,
    makeTransport({
      matchEpisode: async () =>
        envelope({ ok: false, status: 0, kind: "unconfigured", body: null, message: "Not configured" }),
    }),
  );
  expect(unconfigured.ok).toBe(false);
  if (!unconfigured.ok) expect(unconfigured.kind).toBe("unconfigured");

  const auth401 = await fetchDanDanPlayCommentsDetailed(
    10001,
    {},
    makeTransport({
      fetchComments: async () =>
        envelope({ ok: false, status: 401, kind: "auth_failed", body: null, errorCode: "401" }),
    }),
  );
  expect(auth401.ok).toBe(false);
  if (!auth401.ok) expect(auth401.kind).toBe("auth_failed");

  const auth403 = await fetchDanDanPlayCommentsDetailed(
    10001,
    {},
    makeTransport({
      fetchComments: async () =>
        envelope({ ok: false, status: 403, kind: "auth_failed", body: null, errorCode: "403" }),
    }),
  );
  expect(auth403.ok).toBe(false);
  if (!auth403.ok) expect(auth403.kind).toBe("auth_failed");

  const serviceError = await searchDanDanPlayEpisodesDetailed(
    "Frieren",
    1,
    makeTransport({
      searchEpisodes: async () =>
        envelope({
          body: JSON.stringify({
            errorCode: 1002,
            success: false,
            errorMessage: "Quota exceeded",
          }),
        }),
    }),
  );
  expect(serviceError.ok).toBe(false);
  if (!serviceError.ok) {
    expect(serviceError.kind).toBe("service_error");
    expect(serviceError.errorCode).toBe(1002);
  }

  const networkTimeout = await fetchDanDanPlayCommentsDetailed(
    10001,
    {},
    makeTransport({
      fetchComments: async () =>
        envelope({ ok: false, status: 0, kind: "timeout", body: null, message: "Timed out" }),
    }),
  );
  expect(networkTimeout.ok).toBe(false);
  if (!networkTimeout.ok) expect(networkTimeout.kind).toBe("network_error");

  const invalidJson = await fetchDanDanPlayCommentsDetailed(
    10001,
    {},
    makeTransport({
      fetchComments: async () => envelope({ body: "not-valid-json{" }),
    }),
  );
  expect(invalidJson.ok).toBe(false);
  if (!invalidJson.ok) expect(invalidJson.kind).toBe("invalid_response");

  const genuineEmpty = await fetchDanDanPlayCommentsDetailed(
    10001,
    {},
    makeTransport({
      fetchComments: async () => envelope({ body: JSON.stringify({ count: 0, comments: [] }) }),
    }),
  );
  expect(genuineEmpty).toEqual({ ok: true, data: [] });
});

test("comments preserve cid and deduplicate by cid while sorting by timestamp", async () => {
  const transport = makeTransport({
    fetchComments: async () =>
      envelope({
        body: JSON.stringify({
          count: 4,
          comments: [
            { cid: 2002, p: "15.2,1,16777215,u1", m: "Nice scene" },
            { cid: 2001, p: "4.0,5,16711680,u2", m: "OP!" },
            { cid: 2002, p: "15.2,1,16777215,u1", m: "Duplicate of 2002" },
            { p: "10.0,4,65280,u3", m: "No cid comment" },
          ],
        }),
      }),
  });

  const result = await fetchDanDanPlayCommentsDetailed(10001, {}, transport);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.length).toBe(3);
  expect(result.data[0]?.cid).toBe(2001);
  expect(result.data[0]?.mode).toBe("top");
  expect(result.data[0]?.text).toBe("OP!");
  expect(result.data[1]?.cid).toBeUndefined();
  expect(result.data[1]?.mode).toBe("bottom");
  expect(result.data[2]?.cid).toBe(2002);
  expect(result.data[2]?.text).toBe("Nice scene");
});

test("search does not truncate results at 20 items", async () => {
  const episodes = Array.from({ length: 25 }, (_, i) => ({
    episodeId: 50000 + i + 1,
    episodeTitle: `Episode ${i + 1}`,
  }));
  const transport = makeTransport({
    searchEpisodes: async () =>
      envelope({
        body: JSON.stringify({
          errorCode: 0,
          success: true,
          animes: [{ animeId: 99, animeTitle: "Long Anime", episodes }],
        }),
      }),
  });

  const result = await searchDanDanPlayEpisodesDetailed("Long Anime", undefined, transport);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.data.length).toBe(25);
  expect(result.data[24]?.episodeId).toBe(50025);
});

test("API host ordering persists, invalid changes preserve it, and reset restores the official host", () => {
  const original = getDanmakuApiHosts();
  const mirror = "https://mirror.example.org/proxy";
  try {
    expect(setDanmakuApiHosts(["Mirror.example.org/proxy/", DEFAULT_DANMAKU_API_HOST, mirror]).ok).toBe(true);
    expect(getDanmakuApiHosts()).toEqual([mirror, DEFAULT_DANMAKU_API_HOST]);
    expect(setDanmakuApiHosts(["http://remote.example.org"]).ok).toBe(false);
    expect(getDanmakuApiHosts()).toEqual([mirror, DEFAULT_DANMAKU_API_HOST]);
    expect(setDanmakuApiHosts([]).ok).toBe(true);
    expect(getDanmakuApiHosts()).toEqual([DEFAULT_DANMAKU_API_HOST]);
  } finally {
    setDanmakuApiHosts(original);
  }
});

test("filters out advanced/script danmaku (mode >= 7), decodes numeric XML entities, and preserves episode/season 0", async () => {
  // DanDanPlay JSON comments: mode 7/8 must be dropped so raw JSON/code never scrolls on screen.
  const transport = makeTransport({
    fetchComments: async () =>
      envelope({
        body: JSON.stringify({
          count: 3,
          comments: [
            { cid: 1, p: "5.0,1,16777215,u1", m: "Normal scroll" },
            { cid: 2, p: "6.0,7,16777215,u2", m: '[0.1,0.2,"1-1",5,"Positioned"]' },
            { cid: 3, p: "7.0,8,16777215,u3", m: "Script.run()" },
          ],
        }),
      }),
  });
  const apiComments = await fetchDanDanPlayCommentsDetailed(10001, {}, transport);
  expect(apiComments.ok).toBe(true);
  if (apiComments.ok) {
    expect(apiComments.data.map((c) => c.text)).toEqual(["Normal scroll"]);
  }

  // Bilibili XML: attribute order, single quotes, numeric entities, and mode 7 filtering.
  const xml = `
    <i>
      <d id="10" p='2.0,1,24,16777215'>It&#39;s &#x1F600;!</d>
      <d p="3.0,7,24,16777215">[0.5,0.5,"1-1",3,"raw json"]</d>
    </i>
  `;
  const xmlComments = parseBilibiliXmlDanmaku(xml);
  expect(xmlComments.length).toBe(1);
  expect(xmlComments[0]?.text).toBe("It's 😀!");

  // SP/OVA with season 0 / episode 0 must keep S00 E00 instead of dropping falsy 0.
  expect(
    buildMatchFileName({
      Id: "sp-0",
      Name: "Prologue",
      Type: "Episode",
      SeriesName: "Frieren",
      ParentIndexNumber: 0,
      IndexNumber: 0,
    }),
  ).toBe("Frieren S00 E00 Prologue");
});
