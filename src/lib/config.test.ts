import { expect, test } from "nsh/test";
import { decodeProfile, encodeProfile } from "./config";
import { snapshotTrackerPreferences } from "./trackers/store";
import { sources } from "../sources";

test("decodeProfile reads legacy Profile v2 without sources.jellyfin and defaults kind to emby", () => {
  const raw = JSON.stringify({
    version: 2,
    app: {
      locale: "zh-CN",
      deviceId: "dev-1",
      theme: {},
    },
    sources: {
      emby: [
        {
          id: "srv-1",
          name: "Home Emby",
          url: "http://192.168.1.8:8096",
          userId: "u-1",
          username: "alice",
        },
      ],
      active: { kind: "emby", id: "srv-1" },
    },
  });

  const decoded = decodeProfile(raw, false);
  expect(decoded.servers).toHaveLength(1);
  expect(decoded.servers?.[0]).toMatchObject({
    id: "srv-1",
    kind: "emby",
    name: "Home Emby",
  });
  expect(decoded.activeServerRef).toEqual({ kind: "emby", id: "srv-1" });
});

test("encodeProfile and decodeProfile preserve both Emby and Jellyfin sources even with identical server IDs", () => {
  const encoded = encodeProfile(
    [
      {
        id: "shared-id",
        kind: "emby",
        name: "My Emby",
        url: "http://192.168.1.8:8096",
        userId: "u-e",
        username: "alice",
      },
      {
        id: "shared-id",
        kind: "jellyfin",
        name: "My Jellyfin",
        url: "https://media.example.com/jellyfin",
        userId: "u-j",
        username: "bob",
      },
    ],
    { kind: "jellyfin", id: "shared-id" },
    snapshotTrackerPreferences(),
  );

  expect(encoded.version).toBe(2);
  expect(encoded.sources.emby).toHaveLength(1);
  expect(encoded.sources.jellyfin).toHaveLength(1);
  expect(encoded.sources.active).toEqual({ kind: "jellyfin", id: "shared-id" });

  const roundTripped = decodeProfile(JSON.stringify(encoded), false);
  expect(roundTripped.servers).toHaveLength(2);
  expect(roundTripped.servers?.find((s) => s.kind === "jellyfin")?.name).toBe("My Jellyfin");
  expect(roundTripped.activeServerRef).toEqual({ kind: "jellyfin", id: "shared-id" });
});

test("sources.jellyfin builds image URLs without /emby prefix", () => {
  const card = sources.jellyfin.card("https://media.example.com/jellyfin", {
    Id: "mv-1",
    Name: "Dune",
    Type: "Movie",
    ImageTags: { Primary: "tag-p" },
    BackdropImageTags: ["tag-b"],
  });
  expect(card.image("portrait")).toBe(
    "https://media.example.com/jellyfin/Items/mv-1/Images/Primary?maxWidth=480&quality=90&tag=tag-p",
  );
  expect(card.image("hero")).toBe(
    "https://media.example.com/jellyfin/Items/mv-1/Images/Backdrop?maxWidth=1920&quality=90&tag=tag-b",
  );

  const col = sources.jellyfin.collection("https://media.example.com/jellyfin", {
    Id: "lib-1",
    Name: "Movies",
    ImageTags: { Primary: "tag-c" },
  });
  expect(col.cover).toBe(
    "https://media.example.com/jellyfin/Items/lib-1/Images/Primary?maxWidth=640&quality=90&tag=tag-c",
  );
});
