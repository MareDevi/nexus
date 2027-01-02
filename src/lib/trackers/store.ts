import { signal } from "nsh";
import { t } from "nsh/i18n";
import { OAuthCallback, SecretStore, StateStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import type { FetchLike } from "../http";
import { logger } from "../logger";
import type { SourceAccount, SourceIdentity, WorkMetadata } from "../../sources/catalog";
import {
  getTrackerAdapter,
  pickProviderId,
  TRACKER_ORDER,
  createOAuthState,
  createPkceVerifier,
  type TrackerAccountConfig,
  type TrackerEntryStatus,
  type TrackerId,
  type TrackerPreferences,
  type TrackerProgressUpdate,
  type TrackerRetryJob,
  type TrackerScrobbleEvent,
  type TrackerSearchCandidate,
  type TrackerTokenBundle,
} from "./index";

export const DEFAULT_SYNC_THRESHOLD_OPTIONS = [75, 80, 85, 90, 95] as const;

function defaultAccounts(): Record<TrackerId, TrackerAccountConfig> {
  return {
    bangumi: { id: "bangumi", enabled: true, clientId: "", redirectPort: 43822 },
    anilist: { id: "anilist", enabled: true, clientId: "", redirectPort: 43821 },
    mal: { id: "mal", enabled: true, clientId: "", redirectPort: 43823 },
    trakt: { id: "trakt", enabled: true, clientId: "", redirectPort: 43824 },
    simkl: { id: "simkl", enabled: true, clientId: "", redirectPort: 43825 },
  };
}

export const trackerAutoSyncEnabled = signal<boolean>(true);
export const trackerAutoSyncThreshold = signal<number>(85);
export const trackerAccounts = signal<Record<TrackerId, TrackerAccountConfig>>(defaultAccounts());
export const trackerBindings = signal<Record<string, Partial<Record<TrackerId, string>>>>({});
export const trackerRetryQueue = signal<TrackerRetryJob[]>([]);
export const trackerAuthStatus = signal<Record<TrackerId, boolean>>({
  bangumi: false,
  anilist: false,
  mal: false,
  trakt: false,
  simkl: false,
});
export const trackerClientSecrets = signal<Record<TrackerId, string>>({
  bangumi: "",
  anilist: "",
  mal: "",
  trakt: "",
  simkl: "",
});
export const trackerAuthorizingId = signal<TrackerId | null>(null);

export interface TrackerGlobalSettings {
  autoSyncEnabled: boolean;
  autoSyncThresholdPercent: number;
  accounts: Record<TrackerId, TrackerAccountConfig>;
}

let activeTrackerSourceId: string | null = null;
let authGeneration = 0;
let callbackState: string | null = null;

export type TrackerSourceIdentity = Pick<SourceIdentity, "sourceId" | "userId">;

interface TrackerPersistence {
  listBindings(sourceId: string): string;
  upsertBinding(json: string): boolean;
  deleteBinding(sourceId: string, itemId: string, trackerId: string): boolean;
  clearBindingsForTracker(sourceId: string, trackerId: string): boolean;
  listRetries(sourceId: string): string;
  replaceRetries(sourceId: string, jobsJson: string): boolean;
}

const defaultTrackerPersistence: TrackerPersistence = {
  listBindings: (sourceId) => StateStore.listTrackerBindings(sourceId),
  upsertBinding: (json) => StateStore.upsertTrackerBinding(json),
  deleteBinding: (sourceId, itemId, trackerId) =>
    StateStore.deleteTrackerBinding(sourceId, itemId, trackerId),
  clearBindingsForTracker: (sourceId, trackerId) =>
    StateStore.clearTrackerBindingsForTracker(sourceId, trackerId),
  listRetries: (sourceId) => StateStore.listTrackerRetries(sourceId),
  replaceRetries: (sourceId, jobsJson) => StateStore.replaceTrackerRetries(sourceId, jobsJson),
};

let trackerPersistence: TrackerPersistence = { ...defaultTrackerPersistence };

export function setTrackerStoreDepsForTest(overrides: Partial<TrackerPersistence>): void {
  trackerPersistence = { ...defaultTrackerPersistence, ...overrides };
}

export function resetTrackerStoreDepsForTest(): void {
  trackerPersistence = { ...defaultTrackerPersistence };
}

interface StoredTrackerSource {
  id: string;
  userId: string;
  enabled: boolean;
}

function findStoredSourceAccount(sourceId: string): StoredTrackerSource | null {
  if (!sourceId) return null;
  try {
    const rows = JSON.parse(StateStore.listSources(false)) as Array<{
      id?: string;
      accountId?: string | null;
      enabled?: boolean;
      deletedAt?: number | null;
    }>;
    if (!Array.isArray(rows)) return null;
    const row = rows.find((r) => r && r.id === sourceId && !r.deletedAt);
    if (!row) return null;
    return {
      id: sourceId,
      userId: (row.accountId ?? "").trim(),
      enabled: row.enabled !== false,
    };
  } catch {
    return null;
  }
}

interface ResolvedTrackerIdentity {
  identity: TrackerSourceIdentity | null;
  mismatch: boolean;
}

function activeTrackerIdentity(): TrackerSourceIdentity | null {
  const server = currentServer?.() ?? null;
  const sourceId = activeTrackerSourceId ?? server?.id ?? null;
  if (!sourceId) return null;
  const userId = server?.userId?.trim() ?? "";
  return userId ? { sourceId, userId } : null;
}

function resolveTrackerIdentity(source?: TrackerSourceIdentity | null): ResolvedTrackerIdentity {
  if (source) {
    const sourceId = source.sourceId?.trim() ?? "";
    const userId = source.userId?.trim() ?? "";
    if (!sourceId || !userId) return { identity: null, mismatch: true };
    const stored = findStoredSourceAccount(sourceId);
    if (!stored || stored.userId !== userId || !stored.enabled) {
      return { identity: null, mismatch: true };
    }
    return { identity: { sourceId, userId }, mismatch: false };
  }
  const active = activeTrackerIdentity();
  if (active) {
    const stored = findStoredSourceAccount(active.sourceId);
    if (stored && stored.userId && stored.userId !== active.userId) {
      return { identity: null, mismatch: true };
    }
  }
  return { identity: active, mismatch: false };
}

function identityScope(identity: TrackerSourceIdentity | null): string {
  return identity ? `${identity.sourceId}:${identity.userId}` : "unscoped";
}

function usesActiveMemory(identity: TrackerSourceIdentity | null): boolean {
  if (!activeTrackerSourceId) return identity === null;
  if (!identity) return true;
  const server = currentServer?.() ?? null;
  return (
    identity.sourceId === activeTrackerSourceId &&
    (!server || (server.id === identity.sourceId && server.userId === identity.userId))
  );
}

function isIdentityStillValid(identity: TrackerSourceIdentity | null): boolean {
  if (!identity) return true;
  const stored = findStoredSourceAccount(identity.sourceId);
  return Boolean(stored && stored.enabled && stored.userId === identity.userId);
}

interface StoredBindingRow {
  itemId: string;
  trackerId: TrackerId;
  remoteId: string;
  ownerHash: string | null;
}

function readStoredBindingRows(sourceId: string): StoredBindingRow[] {
  try {
    const rows = JSON.parse(trackerPersistence.listBindings(sourceId)) as Array<{
      itemId?: string;
      trackerId?: string;
      remoteId?: string;
      ownerHash?: string | null;
    }>;
    if (!Array.isArray(rows)) return [];
    return rows
      .filter(
        (row) =>
          row &&
          typeof row.itemId === "string" &&
          row.itemId &&
          typeof row.trackerId === "string" &&
          (TRACKER_ORDER as string[]).includes(row.trackerId) &&
          typeof row.remoteId === "string" &&
          row.remoteId,
      )
      .map((row) => ({
        itemId: row.itemId!,
        trackerId: row.trackerId as TrackerId,
        remoteId: row.remoteId!,
        ownerHash: row.ownerHash ?? null,
      }));
  } catch {
    return [];
  }
}

function loadStoredBindingsMap(
  sourceId: string,
): Record<string, Partial<Record<TrackerId, string>>> {
  const loaded: Record<string, Partial<Record<TrackerId, string>>> = Object.create(null);
  for (const row of readStoredBindingRows(sourceId)) {
    (loaded[row.itemId] ??= {})[row.trackerId] = row.remoteId;
  }
  return loaded;
}

interface ReadBinding {
  remoteId: string;
  ownerHash: string | null;
}

function readBindingForIdentity(
  identity: TrackerSourceIdentity | null,
  key: string,
  id: TrackerId,
): ReadBinding | null {
  if (usesActiveMemory(identity)) {
    const bound = trackerBindings()[key]?.[id];
    if (!bound) return null;
    return { remoteId: bound, ownerHash: bindingOwners[id] ?? null };
  }
  if (!identity) return null;
  const rows = readStoredBindingRows(identity.sourceId);
  const row = rows.find((entry) => entry.itemId === key && entry.trackerId === id);
  return row ? { remoteId: row.remoteId, ownerHash: row.ownerHash } : null;
}

function bindingsForIdentity(
  identity: TrackerSourceIdentity | null,
): Record<string, Partial<Record<TrackerId, string>>> {
  if (usesActiveMemory(identity)) return trackerBindings();
  if (!identity) return Object.create(null);
  return loadStoredBindingsMap(identity.sourceId);
}

function parseRetryRows(sourceId: string, raw: string): TrackerRetryJob[] {
  try {
    const retries = JSON.parse(raw) as Array<{
      id: string;
      sourceId?: string;
      itemId: string;
      trackerId: TrackerId;
      remoteId: string;
      title: string;
      update: TrackerProgressUpdate;
      attempts: number;
      lastError?: string | null;
      createdAt: number;
    }>;
    if (!Array.isArray(retries)) return [];
    return retries.map((r) => ({
      id: r.id,
      trackerId: r.trackerId,
      embyItemId: r.itemId,
      remoteId: r.remoteId,
      title: r.title,
      update: r.update,
      attempts: r.attempts,
      lastError: r.lastError ?? undefined,
      createdAt: r.createdAt,
      sourceId: r.sourceId ?? sourceId,
      ...(r as { userId?: string }).userId ? { userId: (r as { userId?: string }).userId } : {},
    }));
  } catch {
    return [];
  }
}

function readRetriesForIdentity(identity: TrackerSourceIdentity | null): TrackerRetryJob[] {
  if (usesActiveMemory(identity)) return trackerRetryQueue();
  if (!identity) return [];
  return parseRetryRows(identity.sourceId, trackerPersistence.listRetries(identity.sourceId));
}

function serializeRetryJobs(sourceId: string, jobs: TrackerRetryJob[]): string {
  const payload = jobs.map((j) => ({
    id: j.id,
    sourceId: j.sourceId ?? sourceId,
    itemId: j.embyItemId,
    trackerId: j.trackerId,
    remoteId: j.remoteId,
    title: j.title,
    update: j.update,
    attempts: j.attempts,
    lastError: j.lastError ?? null,
    createdAt: j.createdAt,
  }));
  return JSON.stringify(payload);
}

function persistRetryJobs(sourceId: string | null, jobs: TrackerRetryJob[]): boolean {
  if (!sourceId) return true;
  return trackerPersistence.replaceRetries(sourceId, serializeRetryJobs(sourceId, jobs));
}

export function pendingTrackerCounts() {
  return { bindings: 0, retries: 0 };
}

export function discardPendingTrackerData(): void {
  // No-op: per-source bindings are isolated directly in SQLite.
}

let sourceGeneration = 0;
const accountGeneration: Record<TrackerId, number> = {
  anilist: 0,
  bangumi: 0,
  mal: 0,
  trakt: 0,
  simkl: 0,
};
let sequence = 0;
const latestIntent = new Map<string, number>();
const writes = new Map<string, Promise<void>>();

async function orderedWrite(key: string, action: () => Promise<void>): Promise<void> {
  const previous = writes.get(key) ?? Promise.resolve();
  const next = previous.then(action, action);
  writes.set(key, next);
  try {
    await next;
  } finally {
    if (writes.get(key) === next) writes.delete(key);
  }
}

let bindingOwners: NonNullable<TrackerPreferences["bindingOwners"]> = {};

function bindingOwnerFor(id: TrackerId, identity: TrackerSourceIdentity | null): string | undefined {
  const server = currentServer?.();
  const sourceId = identity?.sourceId ?? activeTrackerSourceId ?? server?.id;
  if (!sourceId) return;
  const token = getTrackerAccessToken(id);
  if (!token) return;
  const userId = identity?.userId ?? server?.userId ?? "";
  return crypto.createHmac("sha256", token)
    .update(JSON.stringify(["nexus-binding", sourceId, userId, id]))
    .digest("hex");
}

function persistRetryQueue(jobs: TrackerRetryJob[] = trackerRetryQueue()): boolean {
  return persistRetryJobs(activeTrackerSourceId, jobs);
}

function clearTrackerStateForPlatform(platform: TrackerId, strict = false): boolean {
  resetDetailTrackers();
  accountGeneration[platform]++;
  delete bindingOwners[platform];
  const nextBindings: TrackerPreferences["bindings"] = Object.create(null);
  for (const [key, targets] of Object.entries(trackerBindings())) {
    const rest: Partial<Record<TrackerId, string>> = {};
    for (const id of TRACKER_ORDER) {
      if (id !== platform && targets?.[id]) rest[id] = targets[id];
    }
    if (Object.keys(rest).length > 0) nextBindings[key] = rest;
  }
  const nextQueue = trackerRetryQueue().filter((j) => j.trackerId !== platform);
  let persisted = true;
  if (activeTrackerSourceId) {
    persisted =
      trackerPersistence.clearBindingsForTracker(activeTrackerSourceId, platform) &&
      persistRetryJobs(activeTrackerSourceId, nextQueue);
    if (strict && !persisted) {
      accountGeneration[platform]--;
      return false;
    }
  }
  trackerBindings.set(nextBindings);
  trackerRetryQueue.set(nextQueue);
  return persisted;
}

export function hydrateTrackerSourceState(sourceId: string | null): void {
  activeTrackerSourceId = sourceId;
  resetDetailTrackers();
  bindingOwners = {};
  if (!sourceId) {
    trackerBindings.set({});
    trackerRetryQueue.set([]);
    return;
  }
  try {
    const rows = readStoredBindingRows(sourceId);
    const loaded: TrackerPreferences["bindings"] = Object.create(null);
    for (const row of rows) {
      (loaded[row.itemId] ??= {})[row.trackerId] = row.remoteId;
      if (row.ownerHash) bindingOwners[row.trackerId] = row.ownerHash;
    }
    trackerBindings.set(loaded);
  } catch {
    trackerBindings.set({});
  }
  try {
    trackerRetryQueue.set(
      parseRetryRows(sourceId, trackerPersistence.listRetries(sourceId)),
    );
  } catch {
    trackerRetryQueue.set([]);
  }
}

export function changeTrackerSource(sourceId?: string | null): void {
  cancelTrackerAuthorization();
  sourceGeneration++;
  hydrateTrackerSourceState(sourceId ?? currentServer?.()?.id ?? null);
}

/** Clears persisted tracker bindings and retry jobs belonging to one source. */
export function clearTrackerSourceData(sourceId: string): void {
  if (!sourceId) return;
  for (const id of TRACKER_ORDER) {
    trackerPersistence.clearBindingsForTracker(sourceId, id);
  }
  trackerPersistence.replaceRetries(sourceId, "[]");
  if (activeTrackerSourceId === sourceId) {
    changeTrackerSource(null);
  }
}

/** Live tracker entries for the currently viewed DetailScreen item. */
export const detailTrackerEntries = signal<Partial<Record<TrackerId, TrackerEntryStatus>>>({});
export const detailTrackerLoading = signal<boolean>(false);

export const detailTrackerContext = signal<{ itemId: string; key: string; sourceKey?: string } | null>(null);
export const detailTrackerSaving = signal<Partial<Record<TrackerId, boolean>>>({});

export function resetDetailTrackers(): void {
  detailTrackerContext.set(null);
  detailTrackerEntries.set({});
  detailTrackerLoading.set(false);
  detailTrackerSaving.set({});
}

let persistHook: (() => boolean) | null = null;

let currentServer: (() => SourceAccount | null) | undefined;

export function registerTrackerPersistHook(hook: () => boolean, server: () => SourceAccount | null): void {
  currentServer = server;
  persistHook = hook;
}

function notifyPersist(): void {
  persistHook?.();
}

function accessTokenKey(id: TrackerId): string {
  return `tracker:${id}:access`;
}

function refreshTokenKey(id: TrackerId): string {
  return `tracker:${id}:refresh`;
}

function clientSecretKey(id: TrackerId): string {
  return `tracker:${id}:client_secret`;
}

export function getTrackerClientSecret(id: TrackerId): string {
  try {
    return SecretStore.getSecret(clientSecretKey(id)) || "";
  } catch {
    return "";
  }
}

export function saveTrackerClientSecret(id: TrackerId, secret: string): void {
  const clean = secret.trim();
  const key = clientSecretKey(id);
  const ok = clean ? SecretStore.setSecret(key, clean) : SecretStore.deleteSecret(key);
  if (!ok || getTrackerClientSecret(id) !== clean) {
    toast(t("tracker.saveClientSecretFailed"));
    return;
  }
  trackerClientSecrets.set({ ...trackerClientSecrets(), [id]: clean });
}

export function getTrackerRedirectUri(id: TrackerId): string {
  const cfg = trackerAccounts()[id];
  const port = cfg.redirectPort || getTrackerAdapter(id).defaultRedirectPort;
  return `http://127.0.0.1:${port}/callback`;
}

export function trackerExpired(id: TrackerId): boolean {
  const expiry = trackerAccounts()[id].expiresAt;
  return expiry !== undefined && expiry <= Date.now();
}

export function getTrackerAccessToken(id: TrackerId): string {
  if (trackerExpired(id)) return "";
  try {
    return SecretStore.getSecret(accessTokenKey(id)) || "";
  } catch {
    return "";
  }
}

let expiryTimer: ReturnType<typeof setTimeout> | undefined;

export function refreshTrackerAuthFlags(): void {
  clearTimeout(expiryTimer);
  const now = Date.now();
  const next = Math.min(...TRACKER_ORDER.map(id => trackerAccounts()[id].expiresAt ?? Infinity)
    .filter(expiry => expiry > now));
  if (Number.isFinite(next)) {
    expiryTimer = setTimeout(refreshTrackerAuthFlags, Math.min(next - now, 2_147_483_647));
  }
  trackerAuthStatus.set({
    bangumi: Boolean(getTrackerAccessToken("bangumi")),
    anilist: Boolean(getTrackerAccessToken("anilist")),
    mal: Boolean(getTrackerAccessToken("mal")),
    trakt: Boolean(getTrackerAccessToken("trakt")),
    simkl: Boolean(getTrackerAccessToken("simkl")),
  });
  trackerClientSecrets.set({
    bangumi: getTrackerClientSecret("bangumi"),
    anilist: getTrackerClientSecret("anilist"),
    mal: getTrackerClientSecret("mal"),
    trakt: getTrackerClientSecret("trakt"),
    simkl: getTrackerClientSecret("simkl"),
  });
}

export function saveTrackerTokens(id: TrackerId, bundle: TrackerTokenBundle): void {
  const token = bundle.accessToken.trim();
  if (bundle.expiresAt !== undefined && bundle.expiresAt <= Date.now()) throw new Error(t("tracker.authExpired"));
  if (!token || !SecretStore.setSecret(accessTokenKey(id), token) ||
      SecretStore.getSecret(accessTokenKey(id)) !== token) throw new Error(t("tracker.saveTokenFailed"));
  clearTrackerStateForPlatform(id);
  const refresh = bundle.refreshToken?.trim();
  const saved = refresh ? SecretStore.setSecret(refreshTokenKey(id), refresh)
    : SecretStore.deleteSecret(refreshTokenKey(id));
  if (!saved) toast(t("tracker.refreshSaveFailed"));
  if (SecretStore.usesFallback(accessTokenKey(id))) toast(t("tracker.secretFallback"));
  trackerAccounts.set({ ...trackerAccounts(), [id]: { ...trackerAccounts()[id], expiresAt: bundle.expiresAt } });
  notifyPersist();
  refreshTrackerAuthFlags();
}

export function saveTrackerManualToken(id: TrackerId, accessToken: string): boolean {
  const clean = accessToken.trim();
  if (!clean) return false;
  cancelTrackerAuthorization();
  try {
    saveTrackerTokens(id, { accessToken: clean });
  } catch {
    toast(t("tracker.saveTokenFailed"));
    return false;
  }
  toast(t("tracker.saveTokenToast", { name: getTrackerAdapter(id).displayName }));
  return true;
}

export function disconnectTracker(id: TrackerId): void {
  cancelTrackerAuthorization();
  clearTrackerStateForPlatform(id);
  const accessCleared = SecretStore.deleteSecret(accessTokenKey(id));
  const refreshCleared = SecretStore.deleteSecret(refreshTokenKey(id));
  if (accessCleared) {
    trackerAccounts.set({ ...trackerAccounts(), [id]: { ...trackerAccounts()[id], expiresAt: undefined } });
  }
  notifyPersist();
  refreshTrackerAuthFlags();
  if (!accessCleared || !refreshCleared || trackerAuthStatus()[id]) {
    toast(t("tracker.clearFailed"));
    return;
  }
  toast(t("tracker.disconnected", { name: getTrackerAdapter(id).displayName }));
}

export function updateTrackerAccountConfig(
  id: TrackerId,
  patch: Partial<Omit<TrackerAccountConfig, "id" | "clientSecret">>,
): void {
  resetDetailTrackers();
  const current = trackerAccounts();
  trackerAccounts.set({
    ...current,
    [id]: { ...current[id], ...patch, id },
  });
  notifyPersist();
}

export function setTrackerAutoSync(enabled: boolean): void {
  trackerAutoSyncEnabled.set(enabled);
  notifyPersist();
}

export function setTrackerSyncThreshold(percent: number): void {
  trackerAutoSyncThreshold.set(Math.max(50, Math.min(100, Math.round(percent))));
  notifyPersist();
}

export function trackerBindingKey(item: Pick<WorkMetadata, "Id" | "SeriesId" | "Type">): string {
  return item.Type === "Episode" && item.SeriesId ? item.SeriesId : item.Id;
}

export function bindTrackerRemoteId(
  embyItemId: string,
  trackerId: TrackerId,
  remoteId: string,
  source?: TrackerSourceIdentity,
): boolean {
  const clean = remoteId.trim();
  const resolved = resolveTrackerIdentity(source);
  if (resolved.mismatch) {
    logger.warn("trackers", "跳过来源身份不一致的追踪绑定", {
      code: "trackers.source_mismatch",
      context: { tracker: trackerId },
    });
    return false;
  }
  const identity = resolved.identity;
  const explicit = source !== undefined;
  const useActive = usesActiveMemory(identity);
  const sourceId = identity?.sourceId ?? activeTrackerSourceId;
  const proof = clean ? bindingOwnerFor(trackerId, identity) : undefined;
  if (clean && currentServer && activeTrackerSourceId && !proof) {
    toast(t("tracker.connectSourceFirst"));
    return false;
  }
  if (clean && explicit && !proof) {
    toast(t("tracker.connectSourceFirst"));
    return false;
  }

  if (clean && useActive && bindingOwners[trackerId] && proof && bindingOwners[trackerId] !== proof) {
    if (!clearTrackerStateForPlatform(trackerId, true)) return false;
  }
  if (clean && !useActive && identity) {
    const rows = readStoredBindingRows(identity.sourceId);
    const mismatched = rows.some(
      (row) =>
        row.trackerId === trackerId &&
        Boolean(row.ownerHash) &&
        (!proof || row.ownerHash !== proof),
    );
    if (mismatched) {
      const existingQueue = readRetriesForIdentity(identity);
      const nextQueue = existingQueue.filter((j) => j.trackerId !== trackerId);
      if (
        !trackerPersistence.clearBindingsForTracker(identity.sourceId, trackerId) ||
        !persistRetryJobs(identity.sourceId, nextQueue)
      ) {
        return false;
      }
    }
  }

  const currentBindings = bindingsForIdentity(identity);
  const currentQueue = readRetriesForIdentity(identity);
  const previousRecord = readBindingForIdentity(identity, embyItemId, trackerId);
  const existing = currentBindings[embyItemId] ?? {};
  const previous = existing[trackerId];
  const nextForItem = { ...existing };
  if (clean) {
    nextForItem[trackerId] = clean;
  } else {
    delete nextForItem[trackerId];
  }
  const nextBindings: TrackerPreferences["bindings"] = {
    ...currentBindings,
    [embyItemId]: nextForItem,
  };
  const nextQueue = currentQueue.filter(
    (j) => j.trackerId !== trackerId || j.embyItemId !== embyItemId,
  );

  if (sourceId) {
    const writeOk = clean
      ? trackerPersistence.upsertBinding(
          JSON.stringify({
            sourceId,
            itemId: embyItemId,
            trackerId,
            remoteId: clean,
            ownerHash: proof ?? null,
            updatedAt: Date.now(),
            deletedAt: null,
          }),
        )
      : trackerPersistence.deleteBinding(sourceId, embyItemId, trackerId);
    if (!writeOk) {
      logger.warn("trackers", "保存追踪绑定失败", {
        code: "trackers.bind_save_failed",
        context: { tracker: trackerId },
      });
      return false;
    }
    if (nextQueue.length !== currentQueue.length) {
      if (!persistRetryJobs(sourceId, nextQueue)) {
        // Best-effort rollback of the binding write since retry queue persistence failed.
        if (previousRecord) {
          trackerPersistence.upsertBinding(
            JSON.stringify({
              sourceId,
              itemId: embyItemId,
              trackerId,
              remoteId: previousRecord.remoteId,
              ownerHash: previousRecord.ownerHash,
              updatedAt: Date.now(),
              deletedAt: null,
            }),
          );
        } else {
          trackerPersistence.deleteBinding(sourceId, embyItemId, trackerId);
        }
        return false;
      }
    }
  }

  if (useActive) {
    if (proof) bindingOwners[trackerId] = proof;
    if (previous) latestIntent.delete(`${trackerId}:${previous}`);
    trackerBindings.set(nextBindings);
    trackerRetryQueue.set(nextQueue);
    if (detailTrackerContext()?.key === embyItemId) resetDetailTrackers();
  }
  return true;
}

export function snapshotTrackerSettings(): TrackerGlobalSettings {
  return {
    autoSyncEnabled: trackerAutoSyncEnabled(),
    autoSyncThresholdPercent: trackerAutoSyncThreshold(),
    accounts: trackerAccounts(),
  };
}

export function snapshotTrackerPreferences(): TrackerPreferences {
  return {
    ...snapshotTrackerSettings(),
    bindings: trackerBindings(),
    bindingOwners: { ...bindingOwners },
    retryQueue: trackerRetryQueue(),
  };
}

export function hydrateTrackerSettings(prefs?: Partial<TrackerGlobalSettings> | null): void {
  cancelTrackerAuthorization();
  const defaults = defaultAccounts();
  if (prefs) {
    if (typeof prefs.autoSyncEnabled === "boolean") {
      trackerAutoSyncEnabled.set(prefs.autoSyncEnabled);
    } else {
      trackerAutoSyncEnabled.set(true);
    }
    if (typeof prefs.autoSyncThresholdPercent === "number") {
      trackerAutoSyncThreshold.set(
        Math.max(50, Math.min(100, Math.round(prefs.autoSyncThresholdPercent))),
      );
    } else {
      trackerAutoSyncThreshold.set(85);
    }
    if (prefs.accounts && typeof prefs.accounts === "object") {
      const merged: Record<TrackerId, TrackerAccountConfig> = { ...defaults };
      for (const id of TRACKER_ORDER) {
        if (prefs.accounts[id]) {
          const account = prefs.accounts[id];
          merged[id] = {
            id,
            enabled: account.enabled ?? defaults[id].enabled,
            clientId: account.clientId ?? "",
            redirectPort: account.redirectPort ?? defaults[id].redirectPort,
            expiresAt: account.expiresAt,
            username: account.username,
          };
        }
      }
      trackerAccounts.set(merged);
    } else {
      trackerAccounts.set(defaults);
    }
  } else {
    trackerAutoSyncEnabled.set(true);
    trackerAutoSyncThreshold.set(85);
    trackerAccounts.set(defaults);
  }
  refreshTrackerAuthFlags();
}

export function hydrateTrackerPreferences(prefs?: Partial<TrackerPreferences> | null): boolean {
  hydrateTrackerSettings(prefs);
  resetDetailTrackers();
  bindingOwners = { ...prefs?.bindingOwners };
  trackerBindings.set(prefs?.bindings ? { ...prefs.bindings } : {});
  trackerRetryQueue.set(Array.isArray(prefs?.retryQueue) ? [...prefs.retryQueue] : []);
  return false;
}

export function cancelTrackerAuthorization(): void {
  authGeneration += 1;
  if (callbackState) OAuthCallback.cancel(callbackState);
  callbackState = null;
  trackerAuthorizingId.set(null);
}

function trackerOAuthError(result: { error?: string; detail?: string }, name: string): string {
  const detail = result.detail?.trim() ?? "";
  switch (result.error) {
    case "denied":
      return t("tracker.oauthDenied", { detail });
    case "state_mismatch":
      return t("tracker.oauthStateMismatch");
    case "missing_code":
      return t("tracker.oauthMissingCode");
    case "cancelled":
      return t("tracker.oauthCancelled");
    case "listen_failed":
      return t("tracker.oauthListenFailed", { detail });
    case "timeout":
      return t("tracker.oauthTimeout");
    default:
      return detail || t("tracker.authIncomplete", { name });
  }
}

export async function authorizeTrackerWithBrowser(
  id: TrackerId,
  fetcher: FetchLike = fetch,
): Promise<boolean> {
  const adapter = getTrackerAdapter(id);
  const baseConfig = trackerAccounts()[id];
  const secret = getTrackerClientSecret(id);
  const config: TrackerAccountConfig = { ...baseConfig, clientSecret: secret };

  if (!config.clientId.trim()) {
    toast(t("tracker.missingClientId", { name: adapter.displayName }));
    return false;
  }
  if ((id === "anilist" || id === "bangumi" || id === "trakt" || id === "simkl") && !secret) {
    toast(t("tracker.missingClientSecret", { name: adapter.displayName }));
    return false;
  }

  cancelTrackerAuthorization();
  const gen = authGeneration;
  const state = createOAuthState();
  trackerAuthorizingId.set(id);
  try {
    const verifier = id === "mal" ? createPkceVerifier(64) : undefined;
    const auth = adapter.buildAuthorizeUrl(config, state, verifier);
    const port = config.redirectPort || adapter.defaultRedirectPort;

    if (!OAuthCallback.listen(port, state)) {
      toast(t("tracker.listenFailed", { port }));
      return false;
    }
    callbackState = state;
    const opened = OAuthCallback.openBrowser(auth.url);
    if (!opened) {
      toast(t("tracker.browserFailed"));
      return false;
    }

    const rawResult = await OAuthCallback.awaitCallback(state, 120, JSON.stringify({
      successTitle: t("tracker.oauthPageSuccessTitle"),
      successHeading: t("tracker.oauthPageSuccessHeading"),
      successBody: t("tracker.oauthPageSuccessBody"),
      errorTitle: t("tracker.oauthPageErrorTitle"),
      errorHeading: t("tracker.oauthPageErrorHeading"),
      errorBody: t("tracker.oauthPageErrorBody"),
    }));
    if (gen !== authGeneration) return false;

    const parsed = JSON.parse(rawResult) as { ok?: boolean; code?: string; error?: string; detail?: string };
    if (!parsed.ok || !parsed.code) {
      logger.warn("trackers", `${adapter.displayName} OAuth 授权未完成`, {
        code: "trackers.oauth_failed",
        error: parsed.detail || parsed.error || "oauth failed",
        context: { tracker: id, reason: parsed.error },
      });
      toast(trackerOAuthError(parsed, adapter.displayName));
      return false;
    }

    const tokens = await adapter.exchangeCode(
      config,
      parsed.code,
      auth.redirectUri,
      auth.codeVerifier,
      fetcher,
    );
    if (gen !== authGeneration) return false;
    saveTrackerTokens(id, tokens);
    toast(t("tracker.authSuccess", { name: adapter.displayName }));
    return true;
  } catch (err) {
    logger.error("trackers", `${adapter.displayName} 授权失败`, {
      code: "trackers.auth_error",
      err,
      context: { tracker: id },
    });
    if (gen === authGeneration) {
      toast(err instanceof Error ? err.message : t("tracker.authFailed", { name: adapter.displayName }));
    }
    return false;
  } finally {
    OAuthCallback.cancel(state);
    if (callbackState === state) callbackState = null;
    if (gen === authGeneration && trackerAuthorizingId() === id) {
      trackerAuthorizingId.set(null);
    }
  }
}

export function resolveItemTrackerRemoteId(
  item: WorkMetadata,
  id: TrackerId,
  source?: TrackerSourceIdentity,
): string | null {
  const resolved = resolveTrackerIdentity(source);
  if (resolved.mismatch) return null;
  const identity = resolved.identity;
  const key = trackerBindingKey(item);
  const binding = readBindingForIdentity(identity, key, id);
  const proof = bindingOwnerFor(id, identity);
  if (binding) {
    if (source !== undefined) {
      if (binding.ownerHash && (!proof || binding.ownerHash !== proof)) return null;
    } else if (currentServer && activeTrackerSourceId) {
      if (!binding.ownerHash || !proof || binding.ownerHash !== proof) return null;
    }
  }
  const bound = binding?.remoteId ?? null;
  if (id === "trakt" || id === "simkl") {
    return bound && /^(movie|show|anime):[1-9]\d*$/.test(bound) ? bound : null;
  }
  const keys = id === "bangumi" ? ["Bangumi", "BangumiId", "Bgm"]
    : id === "anilist" ? ["AniList", "AniListId"] : ["MyAnimeList", "Mal", "MalId"];
  const remoteId = bound ?? pickProviderId(item, keys);
  return remoteId && /^[1-9]\d*$/.test(remoteId) ? remoteId : null;
}

export async function loadDetailTrackerStatuses(
  item: WorkMetadata,
  fetcher: FetchLike = fetch,
  source?: TrackerSourceIdentity,
): Promise<void> {
  resetDetailTrackers();
  const resolved = resolveTrackerIdentity(source);
  if (resolved.mismatch) {
    logger.warn("trackers", "跳过来源身份不一致的详情追踪读取", {
      code: "trackers.source_mismatch",
      context: { itemId: item.Id },
    });
    return;
  }
  const identity = resolved.identity;
  const context = {
    itemId: item.Id,
    key: trackerBindingKey(item),
    ...(identity ? { sourceKey: identityScope(identity) } : {}),
  };
  detailTrackerContext.set(context);
  detailTrackerLoading.set(true);
  try {
    await Promise.all(TRACKER_ORDER.map(async (id) => {
      const cfg = trackerAccounts()[id];
      if (!cfg.enabled) return;
      if (!isIdentityStillValid(identity)) return;
      const remoteId = resolveItemTrackerRemoteId(item, id, source);
      if (!remoteId) return;
      const token = getTrackerAccessToken(id);
      if (!token) return;
      const status = await getTrackerAdapter(id).pullStatus(remoteId, token, fetcher, cfg.clientId).catch(() => null);
      if (detailTrackerContext() === context && isIdentityStillValid(identity) &&
          status?.remoteId === remoteId && status.trackerId === id &&
          token === getTrackerAccessToken(id)) {
        detailTrackerEntries.set({ ...detailTrackerEntries(), [id]: status });
      }
    }));
  } finally {
    if (detailTrackerContext() === context) detailTrackerLoading.set(false);
  }
}

export async function searchTrackerForItem(
  trackerId: TrackerId,
  query: string,
  fetcher: FetchLike = fetch,
  source?: TrackerSourceIdentity,
): Promise<TrackerSearchCandidate[]> {
  if (source !== undefined && resolveTrackerIdentity(source).mismatch) {
    logger.warn("trackers", "跳过来源身份不一致的追踪搜索", {
      code: "trackers.source_mismatch",
      context: { tracker: trackerId },
    });
    return [];
  }
  const token = getTrackerAccessToken(trackerId);
  const clientId = trackerAccounts()[trackerId].clientId;
  return getTrackerAdapter(trackerId).searchCandidates(query, token, fetcher, clientId);
}

export function beginTrackerEdit(
  item: WorkMetadata,
  trackerId: TrackerId,
  source?: TrackerSourceIdentity,
) {
  const resolved = resolveTrackerIdentity(source);
  if (resolved.mismatch) return null;
  const identity = resolved.identity;
  const context = detailTrackerContext();
  const remoteId = resolveItemTrackerRemoteId(item, trackerId, source);
  const token = getTrackerAccessToken(trackerId);
  const expectedSourceKey = identity ? identityScope(identity) : context?.sourceKey;
  if (
    !context ||
    context.itemId !== item.Id ||
    context.key !== trackerBindingKey(item) ||
    (source !== undefined && context.sourceKey !== expectedSourceKey) ||
    !remoteId || !token || !trackerAccounts()[trackerId].enabled ||
    !isIdentityStillValid(identity) ||
    detailTrackerLoading() || detailTrackerSaving()[trackerId]
  ) return null;

  const current = () => detailTrackerContext() === context &&
    isIdentityStillValid(identity) &&
    resolveItemTrackerRemoteId(item, trackerId, source) === remoteId &&
    trackerAccounts()[trackerId].enabled && token === getTrackerAccessToken(trackerId);
  return {
    context, trackerId, remoteId,
    submit: (update: TrackerProgressUpdate) =>
      updateDetailTrackerStatus(item, trackerId, remoteId, token, current, update),
  };
}

async function updateDetailTrackerStatus(
  item: WorkMetadata,
  trackerId: TrackerId,
  remoteId: string,
  token: string,
  current: () => boolean,
  update: TrackerProgressUpdate,
): Promise<void> {
  if (!current() || detailTrackerSaving()[trackerId]) return;
  const adapter = getTrackerAdapter(trackerId);
  const prevEntries = detailTrackerEntries();
  const prev = prevEntries[trackerId];
  if (prev && prev.remoteId !== remoteId) return;
  detailTrackerSaving.set({ ...detailTrackerSaving(), [trackerId]: true });
  const optimistic: TrackerEntryStatus = {
    trackerId,
    remoteId,
    title: prev?.title ?? item.Name,
    status: update.status ?? prev?.status ?? "watching",
    progress: update.progress ?? prev?.progress ?? 0,
    totalEpisodes: prev?.totalEpisodes,
    score: update.score ?? prev?.score ?? 0,
    updatedAt: Date.now(),
  };
  detailTrackerEntries.set({ ...prevEntries, [trackerId]: optimistic });

  try {
    const saved = await adapter.pushProgress(
      remoteId,
      update,
      token,
      fetch,
      trackerAccounts()[trackerId].clientId,
    );
    if (!current()) return;
    detailTrackerEntries.set({
      ...detailTrackerEntries(),
      [trackerId]: {
        ...optimistic,
        status: update.status === undefined ? optimistic.status : saved.status,
        progress: update.progress === undefined ? optimistic.progress : saved.progress,
        score: update.score === undefined ? optimistic.score : saved.score,
        updatedAt: saved.updatedAt ?? optimistic.updatedAt,
      },
    });
    toast(t("tracker.updated", { name: adapter.displayName }));
  } catch (err) {
    if (!current()) return;
    detailTrackerEntries.set({ ...detailTrackerEntries(), [trackerId]: prev });
    toast(err instanceof Error ? err.message : t("tracker.updateFailed", { name: adapter.displayName }));
  } finally {
    if (detailTrackerEntries()[trackerId] === optimistic || current()) {
      detailTrackerSaving.set({ ...detailTrackerSaving(), [trackerId]: false });
    }
  }
}

function nextRetryJob(
  job: Omit<TrackerRetryJob, "id" | "attempts" | "createdAt">,
  identity: TrackerSourceIdentity | null,
): TrackerRetryJob {
  return {
    ...job,
    ...(identity ? { sourceId: identity.sourceId, userId: identity.userId } : {}),
    id: `${job.trackerId}-${Date.now().toString(36)}-${++sequence}`,
    attempts: 1,
    createdAt: Date.now(),
  };
}

function writeRetryQueueForIdentity(
  identity: TrackerSourceIdentity | null,
  nextQueue: TrackerRetryJob[],
): boolean {
  if (usesActiveMemory(identity)) {
    trackerRetryQueue.set(nextQueue);
    return persistRetryQueue(nextQueue);
  }
  if (!identity) return true;
  return persistRetryJobs(identity.sourceId, nextQueue);
}

function removeRetryJobForIdentity(
  identity: TrackerSourceIdentity | null,
  trackerId: TrackerId,
  remoteId: string,
): void {
  const queue = readRetriesForIdentity(identity);
  const filtered = queue.filter((j) => j.trackerId !== trackerId || j.remoteId !== remoteId);
  if (queue.length === filtered.length) return;
  writeRetryQueueForIdentity(identity, filtered);
}

function enqueueRetryJob(
  job: Omit<TrackerRetryJob, "id" | "attempts" | "createdAt">,
  identity: TrackerSourceIdentity | null,
): void {
  const queue = readRetriesForIdentity(identity);
  const dedupKey = `${job.trackerId}:${job.remoteId}`;
  const filtered = queue.filter((j) => `${j.trackerId}:${j.remoteId}` !== dedupKey);
  const next = nextRetryJob(job, identity);
  const nextQueue = [next, ...filtered].slice(0, 50);
  if (!writeRetryQueueForIdentity(identity, nextQueue)) {
    logger.warn("trackers", "保存追踪重试队列失败", {
      code: "trackers.retry_save_failed",
      context: { tracker: job.trackerId, sourceId: identity?.sourceId ?? "unscoped" },
    });
  }
}

export type TrackerSyncStatus =
  | "ok"
  | "disabled"
  | "below-threshold"
  | "no-trackers"
  | "source-mismatch";

export interface TrackerSyncSummary {
  triggered: boolean;
  succeeded: TrackerId[];
  queuedForRetry: TrackerId[];
  skipped?: TrackerId[];
  status?: TrackerSyncStatus;
}

/**
 * Automatically syncs playback progress when progress reaches the configured threshold (default >= 85%).
 */
export async function syncPlaybackProgressToTrackers(
  item: WorkMetadata,
  progressRatio: number,
  options?: { fetcher?: FetchLike; silent?: boolean; source?: TrackerSourceIdentity },
): Promise<TrackerSyncSummary> {
  const fetcher = options?.fetcher ?? fetch;
  const threshold = trackerAutoSyncThreshold() / 100;

  if (!trackerAutoSyncEnabled() || progressRatio < threshold) {
    return {
      triggered: false,
      succeeded: [],
      queuedForRetry: [],
      status: trackerAutoSyncEnabled() ? "below-threshold" : "disabled",
    };
  }

  const accounts = trackerAccounts();
  const activeIds = TRACKER_ORDER.filter(
    (id) => accounts[id].enabled && Boolean(getTrackerAccessToken(id)),
  );
  if (activeIds.length === 0) {
    return {
      triggered: false,
      succeeded: [],
      queuedForRetry: [],
      status: "no-trackers",
    };
  }

  const resolved = resolveTrackerIdentity(options?.source);
  if (resolved.mismatch) {
    logger.warn("trackers", "跳过来源身份不一致的进度同步", {
      code: "trackers.source_mismatch",
      context: { title: item.SeriesName ?? item.Name },
    });
    return {
      triggered: false,
      succeeded: [],
      queuedForRetry: [],
      skipped: activeIds,
      status: "source-mismatch",
    };
  }
  const identity = resolved.identity;
  if (options?.source !== undefined && !identity) {
    return {
      triggered: false,
      succeeded: [],
      queuedForRetry: [],
      skipped: activeIds,
      status: "source-mismatch",
    };
  }
  if (!isIdentityStillValid(identity)) {
    return {
      triggered: false,
      succeeded: [],
      queuedForRetry: [],
      skipped: activeIds,
      status: "source-mismatch",
    };
  }

  const episodeProgress =
    item.Type === "Episode" ? Math.max(1, item.IndexNumber ?? 1) : 1;
  const update: TrackerProgressUpdate =
    item.Type === "Movie"
      ? { status: "completed", progress: 1 }
      : { status: "watching", progress: episodeProgress };

  const succeeded: TrackerId[] = [];
  const queuedForRetry: TrackerId[] = [];
  const skipped: TrackerId[] = [];
  const key = trackerBindingKey(item);

  const source = sourceGeneration;
  const useActiveScope = usesActiveMemory(identity);
  const identityStillValid = () => {
    if (!isIdentityStillValid(identity)) return false;
    if (useActiveScope && identity && source !== sourceGeneration) return false;
    return true;
  };

  await Promise.all(activeIds.map(async (id) => {
    const remoteId = resolveItemTrackerRemoteId(item, id, options?.source);
    if (!remoteId) {
      skipped.push(id);
      return;
    }
    const account = accountGeneration[id];
    const token = getTrackerAccessToken(id);
    const current = () => identityStillValid() && account === accountGeneration[id] &&
      trackerAutoSyncEnabled() && trackerAccounts()[id].enabled &&
      resolveItemTrackerRemoteId(item, id, options?.source) === remoteId &&
      token === getTrackerAccessToken(id);
    if (!current()) {
      skipped.push(id);
      return;
    }
    removeRetryJobForIdentity(identity, id, remoteId);
    const target = `${identityScope(identity)}:${id}:${remoteId}`;
    const intent = ++sequence;
    latestIntent.set(target, intent);
    try {
      await orderedWrite(target, async () => {
        if (!token || latestIntent.get(target) !== intent || !current()) return;
        try {
          await getTrackerAdapter(id).pushProgress(
            remoteId,
            update,
            token,
            fetcher,
            accounts[id].clientId,
          );
          if (latestIntent.get(target) === intent && current()) succeeded.push(id);
        } catch (err) {
          if (latestIntent.get(target) !== intent || !current()) return;
          logger.warn("trackers", `${getTrackerAdapter(id).displayName} 同步进度失败，已加入重试队列`, {
            code: "trackers.sync_failed",
            err,
            context: { tracker: id, remoteId, title: item.SeriesName ?? item.Name },
          });
          enqueueRetryJob({
            trackerId: id, embyItemId: key, remoteId,
            title: item.SeriesName ?? item.Name,
            update,
            lastError: err instanceof Error ? err.message : t("tracker.networkError"),
          }, identity);
          queuedForRetry.push(id);
        }
      });
    } finally {
      if (latestIntent.get(target) === intent) latestIntent.delete(target);
    }
  }));

  if (!options?.silent) {
    if (succeeded.length > 0 && queuedForRetry.length === 0) {
      const names = succeeded.map((id) => getTrackerAdapter(id).displayName).join(" / ");
      toast(t("tracker.syncedProgress", { names }));
    } else if (queuedForRetry.length > 0) {
      const names = queuedForRetry.map((id) => getTrackerAdapter(id).displayName).join(" / ");
      toast(t("tracker.syncFailedQueued", { names }));
    }
  }

  return {
    triggered: true,
    succeeded,
    queuedForRetry,
    ...(skipped.length > 0 ? { skipped } : {}),
    status: "ok",
  };
}

export async function flushTrackerRetryQueue(
  fetcher: FetchLike = fetch,
  source?: TrackerSourceIdentity,
): Promise<{ succeeded: number; remaining: number }> {
  const resolved = resolveTrackerIdentity(source);
  if (resolved.mismatch || (source !== undefined && !resolved.identity)) {
    logger.warn("trackers", "跳过来源身份不一致的重试队列", {
      code: "trackers.source_mismatch",
      context: {},
    });
    return { succeeded: 0, remaining: 0 };
  }
  const identity = resolved.identity;
  if (!isIdentityStillValid(identity)) {
    return { succeeded: 0, remaining: 0 };
  }
  const queue = readRetriesForIdentity(identity);
  if (queue.length === 0) return { succeeded: 0, remaining: 0 };

  const useActiveScope = usesActiveMemory(identity);
  const sourceGen = sourceGeneration;
  let succeeded = 0;
  for (const job of queue) {
    const id = job.trackerId;
    await orderedWrite(`${identityScope(identity)}:${id}:${job.remoteId}`, async () => {
      const currentQueue = readRetriesForIdentity(identity);
      if (!currentQueue.some((j) => j.id === job.id) || !trackerAccounts()[id].enabled) return;
      if (!isIdentityStillValid(identity)) return;
      if (useActiveScope && identity && sourceGen !== sourceGeneration) return;
      const token = getTrackerAccessToken(id);
      if (!token) return;
      try {
        await getTrackerAdapter(id).pushProgress(
          job.remoteId,
          job.update,
          token,
          fetcher,
          trackerAccounts()[id].clientId,
        );
        const after = readRetriesForIdentity(identity);
        if (!after.some((j) => j.id === job.id)) return;
        writeRetryQueueForIdentity(identity, after.filter((j) => j.id !== job.id));
        succeeded++;
      } catch (err) {
        const after = readRetriesForIdentity(identity);
        if (!after.some((j) => j.id === job.id)) return;
        logger.warn("trackers", `${getTrackerAdapter(id).displayName} 重试同步失败`, {
          code: "trackers.retry_failed",
          err,
          context: { tracker: id, remoteId: job.remoteId, attempts: job.attempts + 1 },
        });
        writeRetryQueueForIdentity(
          identity,
          after.map((j) => j.id !== job.id ? j : {
            ...job, attempts: job.attempts + 1,
            lastError: err instanceof Error ? err.message : t("tracker.retryFailed"),
          }),
        );
      }
    });
  }
  return {
    succeeded,
    remaining: readRetriesForIdentity(identity).length,
  };
}

/**
 * Sends a real-time scrobble event (`start` | `pause` | `stop`) to enabled & authorized
 * trackers that support scrobbling (Trakt / Simkl). Best-effort and never throws.
 */
export async function scrobblePlaybackEvent(
  event: TrackerScrobbleEvent,
  item: WorkMetadata | null,
  progressPercent: number,
  options?: { fetcher?: FetchLike; source?: TrackerSourceIdentity },
): Promise<TrackerId[]> {
  if (!item || !trackerAutoSyncEnabled()) return [];
  const resolved = resolveTrackerIdentity(options?.source);
  if (resolved.mismatch) {
    logger.warn("trackers", "跳过来源身份不一致的实时同步", {
      code: "trackers.source_mismatch",
      context: { event },
    });
    return [];
  }
  const identity = resolved.identity;
  if (!isIdentityStillValid(identity)) return [];
  const fetcher = options?.fetcher ?? fetch;
  const accounts = trackerAccounts();
  const sent: TrackerId[] = [];

  await Promise.all(
    TRACKER_ORDER.map(async (id) => {
      const adapter = getTrackerAdapter(id);
      if (!adapter.supportsScrobble || !adapter.scrobble) return;
      const cfg = accounts[id];
      if (!cfg.enabled) return;
      const token = getTrackerAccessToken(id);
      if (!token) return;
      if (!isIdentityStillValid(identity)) return;
      const remoteId = resolveItemTrackerRemoteId(item, id, options?.source) ?? undefined;
      try {
        const ok = await adapter.scrobble(
          event,
          { item, progressPercent, remoteId },
          cfg,
          token,
          fetcher,
        );
        if (ok && isIdentityStillValid(identity)) sent.push(id);
      } catch {
        // Real-time scrobble is best-effort and must never interrupt playback
      }
    }),
  );

  return sent;
}
