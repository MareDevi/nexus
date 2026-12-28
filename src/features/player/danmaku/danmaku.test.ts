import { expect, test } from "nsh/test";
import { parseAssDanmaku, parseBilibiliXmlDanmaku } from "./parser";
import { fetchDanDanPlayComments, matchDanDanPlayEpisode } from "./dandanplay";
import type { FetchLike } from "../../../lib/http";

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

test("DanDanPlay match and comment fetch normalize responses", async () => {
  const mockFetch: FetchLike = async (input) => {
    const url = String(input);
    if (url.endsWith("/match")) {
      return new Response(
        JSON.stringify({
          isMatched: true,
          matches: [
            { episodeId: 10001, animeId: 500, animeTitle: "Frieren", episodeTitle: "Ep 1" },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/comment/10001")) {
      return new Response(
        JSON.stringify({
          comments: [
            { p: "15.2,1,16777215,u1", m: "Nice scene" },
            { p: "4.0,5,16711680,u2", m: "OP!" },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response("{}", { status: 404 });
  };

  const matched = await matchDanDanPlayEpisode(
    { Id: "ep-1", Name: "The Journey's End", Type: "Episode", SeriesName: "Frieren", IndexNumber: 1 },
    1440,
    mockFetch,
  );
  expect(matched?.episodeId).toBe(10001);

  const comments = await fetchDanDanPlayComments(10001, 0, mockFetch);
  expect(comments.length).toBe(2);
  expect(comments[0]?.text).toBe("OP!");
  expect(comments[0]?.mode).toBe("top");
  expect(comments[1]?.text).toBe("Nice scene");
});
