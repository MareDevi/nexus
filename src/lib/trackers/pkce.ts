const UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function generateRandomToken(length = 64): string {
  const clamped = Math.max(16, Math.min(128, Math.floor(length)));
  let out = "";
  for (let i = 0; i < clamped; i++) {
    const idx = Math.floor(Math.random() * UNRESERVED.length);
    out += UNRESERVED[idx] ?? "a";
  }
  return out;
}

export function createOAuthState(): string {
  return `nxs_${generateRandomToken(24)}`;
}

/**
 * Generates an RFC 7636 PKCE verifier (43–128 chars).
 * MyAnimeList OAuth2 v2 explicitly uses `code_challenge_method=plain`.
 */
export function createPkceVerifier(length = 64): string {
  return generateRandomToken(Math.max(43, Math.min(128, length)));
}
