import { normalizeServerUrl } from "../../lib/emby/client";

export function shouldReauthenticateOnEdit(
  existing: { url: string; username: string },
  rawUrl: string,
  username: string,
  password: string,
): boolean {
  if (password.length > 0) return true;
  if (existing.username.trim() !== username.trim()) return true;
  try {
    return normalizeServerUrl(existing.url) !== normalizeServerUrl(rawUrl);
  } catch {
    return true;
  }
}
