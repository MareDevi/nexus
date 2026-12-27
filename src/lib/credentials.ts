import { SecretStore } from "nexus-native";

export type CredentialPayload =
  | { type: "token"; token: string }
  | { type: "basic"; username: string; password: string }
  | {
      type: "oauth";
      accessToken: string;
      refreshToken?: string;
      expiresAt?: number;
      scope?: string;
    }
  | {
      type: "cookie";
      cookie: string;
      userAgent?: string;
      expiresAt?: number;
    };

export function credentialSecretKey(credentialId: string): string {
  return `cred:${credentialId}`;
}

export function saveCredential(credentialId: string, payload: CredentialPayload): boolean {
  const key = credentialSecretKey(credentialId);
  const serialized = JSON.stringify(payload);
  return SecretStore.setSecret(key, serialized) && SecretStore.getSecret(key) === serialized;
}

export function readCredential(credentialId?: string | null): CredentialPayload | null {
  if (!credentialId?.trim()) return null;
  const raw = SecretStore.getSecret(credentialSecretKey(credentialId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CredentialPayload>;
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
      return parsed as CredentialPayload;
    }
  } catch {
    // Allow plain string tokens stored directly under a credential key
  }
  return { type: "token", token: raw };
}

export function readTokenCredential(credentialId?: string | null): string {
  const payload = readCredential(credentialId);
  if (!payload) return "";
  if (payload.type === "token") return payload.token;
  if (payload.type === "oauth") return payload.accessToken;
  return "";
}

export function deleteCredential(credentialId?: string | null): boolean {
  if (!credentialId?.trim()) return true;
  const key = credentialSecretKey(credentialId);
  return SecretStore.deleteSecret(key) && !SecretStore.getSecret(key);
}

export function credentialUsesFallback(credentialId?: string | null): boolean {
  if (!credentialId?.trim()) return false;
  return SecretStore.usesFallback(credentialSecretKey(credentialId));
}
