import { expect, test } from "nsh/test";
import { shouldReauthenticateOnEdit } from "./serverEdit";

test("shouldReauthenticateOnEdit skips re-auth when only renaming without changing credentials", () => {
  const existing = {
    url: "http://10.0.0.2:8096",
    username: "alice",
  };
  expect(shouldReauthenticateOnEdit(existing, "http://10.0.0.2:8096", "alice", "")).toBe(false);
  expect(shouldReauthenticateOnEdit(existing, "http://10.0.0.2:8096/", "alice", "")).toBe(false);
  expect(shouldReauthenticateOnEdit(existing, "http://10.0.0.3:8096", "alice", "")).toBe(true);
  expect(shouldReauthenticateOnEdit(existing, "http://10.0.0.2:8096", "bob", "")).toBe(true);
  expect(shouldReauthenticateOnEdit(existing, "http://10.0.0.2:8096", "alice", "new-secret")).toBe(true);
});
