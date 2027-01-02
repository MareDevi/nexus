import type { SourceKind } from "../sources";
import { setLocale, t } from "nsh/i18n";
import { signal } from "nsh";
import { ConfigStore, DeviceInfo, StateStore } from "nexus-native";
import { toast } from "nsh-shadcn";
import { resolveServerKind, type EmbyServerConfig } from "./emby/types";
import { resolveActiveRouteUrl } from "./mediabrowser/routes";
import {
  hydratePlaybackPreferences,
  snapshotCommonPlaybackPreferences,
  snapshotLocalPlaybackPreferences,
  type CommonPlaybackPreferences,
  type LocalPlaybackPreferences,
} from "../features/player/preferences";
import {
  hydrateRifePreferences,
  registerRifePersistHook,
  snapshotRifePreferences,
  type RifePreferences,
} from "../features/player/rife";
import {
  hydrateThemePreferences,
  loadCustomThemesFromJsonList,
  snapshotThemePreferences,
  type ThemePreferences,
} from "../theme/store";
import {
  hydrateTrackerSettings,
  hydrateTrackerSourceState,
  registerTrackerPersistHook,
  snapshotTrackerSettings,
  type TrackerGlobalSettings,
} from "./trackers/store";
import {
  mediaServerToSourceRecord,
  sourceRecordToMediaServer,
  validateSourceRecord,
  type SourceRecord,
  type SyncScope,
} from "./sourceRegistry";
import {
  CLASSIFICATION_OVERRIDES_SETTING_KEY,
  hydrateClassificationOverrides,
  snapshotClassificationOverrides,
  type ClassificationOverridesSnapshot,
} from "../features/media/catalogPreferences";
import {
  hydrateVersionSelections,
  snapshotVersionSelections,
  VERSION_SELECTIONS_SETTING_KEY,
  type VersionSelectionsSnapshot,
} from "../features/detail/versionPreferences";

type Language = "zh-CN" | "en" | null;
export const language = signal<Language>(null);

export const SETTINGS_NS = {
  locale: "app.locale",
  theme: "theme",
  playbackCommon: "playback.common",
  playbackLocal: "playback.local",
  playbackRife: "playback.rife",
  trackersConfig: "trackers.config",
  deviceIdentity: "device.identity",
  activeSource: "ui.active_source",
  multiServerBrowse: "library.multi_server_browse",
  tmdbEnrichment: "metadata.tmdb_enabled",
  classificationOverrides: CLASSIFICATION_OVERRIDES_SETTING_KEY,
  versionSelections: VERSION_SELECTIONS_SETTING_KEY,
} as const;

export const SOURCE_SETTINGS_NS = {
  hiddenHomeLibraries: "home.hidden_libraries",
} as const;

export interface ActiveServerRef {
  kind: SourceKind;
  id: string;
}

export const savedSources = signal<SourceRecord[]>([]);
export const savedServers = signal<EmbyServerConfig[]>([]);
export const activeServerRef = signal<ActiveServerRef | null>(null);
export const activeServerId = signal<string | null>(null);
export const hiddenHomeLibraries = signal<Record<string, string[]>>({});
export const deviceIdSignal = signal<string>("");
export const deviceNameSignal = signal<string>(DeviceInfo.deviceName());
export const hostPlatformSignal = signal<string>(DeviceInfo.platform());
export const multiServerBrowseEnabled = signal<boolean>(false);
export const tmdbEnrichmentEnabled = signal<boolean>(false);

type MultiServerBrowseToggleHook = (enabled: boolean) => void;
const multiServerBrowseToggleHooks = new Set<MultiServerBrowseToggleHook>();

export function onMultiServerBrowseToggle(hook: MultiServerBrowseToggleHook): () => void {
  multiServerBrowseToggleHooks.add(hook);
  return () => {
    multiServerBrowseToggleHooks.delete(hook);
  };
}

export function setMultiServerBrowseEnabled(enabled: boolean): boolean {
  if (!writeJsonSetting("global", SETTINGS_NS.multiServerBrowse, enabled)) {
    toast(t("config.saveFailed"));
    return false;
  }
  const changed = multiServerBrowseEnabled() !== enabled;
  multiServerBrowseEnabled.set(enabled);
  if (changed) {
    for (const hook of multiServerBrowseToggleHooks) {
      hook(enabled);
    }
  }
  return true;
}

export function setTmdbEnrichmentEnabled(enabled: boolean): boolean {
  if (!writeJsonSetting("global", SETTINGS_NS.tmdbEnrichment, enabled)) {
    toast(t("config.saveFailed"));
    return false;
  }
  tmdbEnrichmentEnabled.set(enabled);
  return true;
}

export interface SettingBatchWriteEntry {
  scope: SyncScope;
  namespace: string;
  valueJson: string;
}

type SettingsBatchWriter = (entries: readonly SettingBatchWriteEntry[]) => boolean;

let settingsBatchWriter: SettingsBatchWriter = (entries) =>
  StateStore.setSettingsBatch(JSON.stringify(entries));
const persistedSettings = new Map<string, string>();

function settingStorageKey(scope: SyncScope, namespace: string): string {
  return `${scope}\u0000${namespace}`;
}

export function setConfigSettingsWriterForTest(writer: SettingsBatchWriter | null): void {
  settingsBatchWriter =
    writer ?? ((entries) => StateStore.setSettingsBatch(JSON.stringify(entries)));
}

function readJsonSetting<T>(scope: SyncScope, namespace: string): T | null {
  const raw = StateStore.getSetting(scope, namespace);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonSetting(scope: SyncScope, namespace: string, value: unknown): boolean {
  const json = JSON.stringify(value);
  const ok = StateStore.setSetting(scope, namespace, json);
  if (ok) persistedSettings.set(settingStorageKey(scope, namespace), json);
  return ok;
}

function readJsonSourceSetting<T>(sourceId: string, namespace: string): T | null {
  const raw = StateStore.getSourceSetting(sourceId, namespace);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJsonSourceSetting(
  sourceId: string,
  namespace: string,
  syncScope: SyncScope,
  value: unknown,
): boolean {
  return StateStore.setSourceSetting(sourceId, namespace, syncScope, JSON.stringify(value));
}

function parseSourceRecords(raw: string): SourceRecord[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((item): item is SourceRecord => Boolean(item) && typeof item === "object");
  } catch {
    return [];
  }
}

function syncDerivedServers(records: SourceRecord[]): void {
  savedSources.set(records);
  const mediaServers: EmbyServerConfig[] = [];
  for (const record of records) {
    const mapped = sourceRecordToMediaServer(record);
    if (mapped) mediaServers.push(mapped);
  }
  savedServers.set(mediaServers);
}

function loadHiddenLibrariesForSource(sourceId: string | null): void {
  if (!sourceId) return;
  const hidden = readJsonSourceSetting<string[]>(sourceId, SOURCE_SETTINGS_NS.hiddenHomeLibraries);
  const current = hiddenHomeLibraries();
  hiddenHomeLibraries.set({
    ...current,
    [sourceId]: Array.isArray(hidden) ? hidden.filter((id) => typeof id === "string") : [],
  });
}

export function setActiveServerRef(ref: ActiveServerRef | null): void {
  activeServerRef.set(ref);
  activeServerId.set(ref?.id ?? null);
  loadHiddenLibrariesForSource(ref?.id ?? null);
}

export function isServerActive(server: Pick<EmbyServerConfig, "id" | "kind">): boolean {
  const ref = activeServerRef();
  if (!ref) return false;
  return ref.id === server.id && ref.kind === resolveServerKind(server);
}

export function activeHiddenHomeLibraryIds(): Set<string> {
  const sourceId = activeServerId();
  if (!sourceId) return new Set();
  return new Set(hiddenHomeLibraries()[sourceId] ?? []);
}

export function setHomeLibraryVisible(libraryId: string, visible: boolean): void {
  const sourceId = activeServerId();
  if (!sourceId) return;
  const current = hiddenHomeLibraries();
  const prevList = current[sourceId] ?? [];
  const nextSet = new Set(prevList);
  if (visible) nextSet.delete(libraryId);
  else nextSet.add(libraryId);
  const nextList = [...nextSet];
  const nextMap = { ...current, [sourceId]: nextList };
  hiddenHomeLibraries.set(nextMap);
  if (!writeJsonSourceSetting(sourceId, SOURCE_SETTINGS_NS.hiddenHomeLibraries, "global", nextList)) {
    hiddenHomeLibraries.set(current);
    toast(t("config.saveFailed"));
  }
}

export function showAllHomeLibraries(): void {
  const sourceId = activeServerId();
  if (!sourceId) return;
  const current = hiddenHomeLibraries();
  if (!(current[sourceId]?.length)) return;
  const nextMap = { ...current, [sourceId]: [] };
  hiddenHomeLibraries.set(nextMap);
  if (!writeJsonSourceSetting(sourceId, SOURCE_SETTINGS_NS.hiddenHomeLibraries, "global", [])) {
    hiddenHomeLibraries.set(current);
    toast(t("config.saveFailed"));
  }
}

export function activeServer(): EmbyServerConfig | null {
  const ref = activeServerRef();
  if (!ref) return null;
  const base =
    savedServers().find((s) => s.id === ref.id && resolveServerKind(s) === ref.kind) ?? null;
  if (!base) return null;
  const effectiveUrl = resolveActiveRouteUrl(base);
  return effectiveUrl === base.url ? base : { ...base, url: effectiveUrl };
}

export function changeLanguage(next: Language): void {
  const previous = language();
  language.set(next);
  if (writeJsonSetting("global", SETTINGS_NS.locale, next)) {
    setLocale(next);
  } else {
    language.set(previous);
    toast(t("config.saveFailed"));
  }
}

export function saveSourceRecord(record: SourceRecord): boolean {
  if (!validateSourceRecord(record)) return false;
  if (!StateStore.upsertSource(JSON.stringify(record))) return false;
  reloadSourcesFromStore();
  return true;
}

export function saveMediaServer(server: EmbyServerConfig): boolean {
  const existing = savedSources().find((s) => s.id === server.id) ?? null;
  const record = mediaServerToSourceRecord(server, existing, savedSources().length);
  return saveSourceRecord(record);
}

export function removeSourceRecord(sourceId: string): boolean {
  if (!StateStore.softDeleteSource(sourceId)) return false;
  reloadSourcesFromStore();
  if (activeServerId() === sourceId) {
    persistActiveSourceRef(null);
  }
  return true;
}

export function reorderSavedSources(orderedIds: string[]): boolean {
  if (!StateStore.reorderSources(JSON.stringify(orderedIds))) return false;
  reloadSourcesFromStore();
  return true;
}

export function persistActiveSourceRef(ref: ActiveServerRef | null): boolean {
  if (!writeJsonSetting("device", SETTINGS_NS.activeSource, ref)) return false;
  setActiveServerRef(ref);
  hydrateTrackerSourceState(ref?.id ?? null);
  return true;
}

export function reloadSourcesFromStore(): SourceRecord[] {
  const records = parseSourceRecords(StateStore.listSources(false));
  syncDerivedServers(records);
  return records;
}

function buildAppConfigEntries(): SettingBatchWriteEntry[] {
  const deviceId = deviceIdSignal() || DeviceInfo.generateDeviceId();
  if (!deviceIdSignal()) deviceIdSignal.set(deviceId);
  const entry = (scope: SyncScope, namespace: string, value: unknown): SettingBatchWriteEntry => ({
    scope,
    namespace,
    valueJson: JSON.stringify(value),
  });
  return [
    entry("global", SETTINGS_NS.locale, language()),
    entry("global", SETTINGS_NS.theme, snapshotThemePreferences()),
    entry("global", SETTINGS_NS.playbackCommon, snapshotCommonPlaybackPreferences()),
    entry("device", SETTINGS_NS.playbackLocal, snapshotLocalPlaybackPreferences()),
    entry("device", SETTINGS_NS.playbackRife, snapshotRifePreferences()),
    entry("global", SETTINGS_NS.trackersConfig, snapshotTrackerSettings()),
    entry("global", SETTINGS_NS.multiServerBrowse, multiServerBrowseEnabled()),
    entry("global", SETTINGS_NS.tmdbEnrichment, tmdbEnrichmentEnabled()),
    entry("global", SETTINGS_NS.classificationOverrides, snapshotClassificationOverrides()),
    entry("global", SETTINGS_NS.versionSelections, snapshotVersionSelections()),
    entry("device", SETTINGS_NS.deviceIdentity, { deviceId }),
  ];
}

function markCurrentSettingsPersisted(): void {
  persistedSettings.clear();
  for (const entry of buildAppConfigEntries()) {
    persistedSettings.set(settingStorageKey(entry.scope, entry.namespace), entry.valueJson);
  }
}

function persistSettingEntries(entries: readonly SettingBatchWriteEntry[]): boolean {
  const changed: SettingBatchWriteEntry[] = [];
  for (const entry of entries) {
    const key = settingStorageKey(entry.scope, entry.namespace);
    if (persistedSettings.get(key) === entry.valueJson) continue;
    if (StateStore.getSetting(entry.scope, entry.namespace) === entry.valueJson) {
      persistedSettings.set(key, entry.valueJson);
      continue;
    }
    changed.push(entry);
  }
  if (changed.length === 0) return true;
  let ok = false;
  try {
    ok = settingsBatchWriter(changed);
  } catch {
    ok = false;
  }
  if (!ok) return false;
  for (const entry of changed) {
    persistedSettings.set(settingStorageKey(entry.scope, entry.namespace), entry.valueJson);
  }
  return true;
}

export function persistAppConfig(): boolean {
  const ok = persistSettingEntries(buildAppConfigEntries());
  if (!ok) {
    toast(t("config.saveFailed"));
  }
  return ok;
}

export function exportConfigSnapshot(): string {
  return StateStore.exportSnapshot();
}

export function importConfigSnapshot(snapshotJson: string): boolean {
  if (!StateStore.importSnapshot(snapshotJson)) return false;
  bootstrapAppState();
  return true;
}

registerTrackerPersistHook(persistAppConfig, activeServer);
registerRifePersistHook(persistAppConfig);

export function bootstrapAppState(): void {
  loadCustomThemesFromJsonList(ConfigStore.listCustomThemes());
  try {
    const savedLocale = readJsonSetting<Language>("global", SETTINGS_NS.locale);
    language.set(savedLocale === "zh-CN" || savedLocale === "en" ? savedLocale : null);
    setLocale(language());

    const identity = readJsonSetting<{ deviceId?: string }>("device", SETTINGS_NS.deviceIdentity);
    if (typeof identity?.deviceId === "string" && identity.deviceId.trim()) {
      deviceIdSignal.set(identity.deviceId);
    } else {
      const generated = DeviceInfo.generateDeviceId();
      deviceIdSignal.set(generated);
      writeJsonSetting("device", SETTINGS_NS.deviceIdentity, { deviceId: generated });
    }

    const records = reloadSourcesFromStore();
    const savedActive = readJsonSetting<ActiveServerRef | null>("device", SETTINGS_NS.activeSource);
    const activeExists =
      savedActive &&
      records.some((r) => r.id === savedActive.id && r.kind === savedActive.kind && r.enabled);
    const resolvedActive = activeExists ? savedActive : null;
    setActiveServerRef(resolvedActive);

    const theme = readJsonSetting<ThemePreferences>("global", SETTINGS_NS.theme);
    hydrateThemePreferences(theme);

    const commonPlayback = readJsonSetting<Partial<CommonPlaybackPreferences>>(
      "global",
      SETTINGS_NS.playbackCommon,
    );
    const localPlayback = readJsonSetting<Partial<LocalPlaybackPreferences>>(
      "device",
      SETTINGS_NS.playbackLocal,
    );
    hydratePlaybackPreferences(commonPlayback, localPlayback);

    const savedRife = readJsonSetting<Partial<RifePreferences>>(
      "device",
      SETTINGS_NS.playbackRife,
    );
    hydrateRifePreferences(savedRife);

    const trackerSettings = readJsonSetting<Partial<TrackerGlobalSettings>>(
      "global",
      SETTINGS_NS.trackersConfig,
    );
    hydrateTrackerSettings(trackerSettings);
    hydrateTrackerSourceState(resolvedActive?.id ?? null);

    const savedMultiServerBrowse = readJsonSetting<boolean>(
      "global",
      SETTINGS_NS.multiServerBrowse,
    );
    multiServerBrowseEnabled.set(savedMultiServerBrowse === true);

    const savedTmdbEnrichment = readJsonSetting<boolean>(
      "global",
      SETTINGS_NS.tmdbEnrichment,
    );
    tmdbEnrichmentEnabled.set(savedTmdbEnrichment === true);

    const savedClassificationOverrides = readJsonSetting<
      Partial<ClassificationOverridesSnapshot>
    >("global", SETTINGS_NS.classificationOverrides);
    hydrateClassificationOverrides(savedClassificationOverrides);

    const savedVersionSelections = readJsonSetting<Partial<VersionSelectionsSnapshot>>(
      "global",
      SETTINGS_NS.versionSelections,
    );
    hydrateVersionSelections(savedVersionSelections);
    markCurrentSettingsPersisted();
  } catch {
    persistedSettings.clear();
    savedSources.set([]);
    savedServers.set([]);
    setActiveServerRef(null);
    multiServerBrowseEnabled.set(false);
    tmdbEnrichmentEnabled.set(false);
    hydrateClassificationOverrides(null);
    hydrateVersionSelections(null);
    hydrateThemePreferences(null);
    hydratePlaybackPreferences(null, null);
    hydrateRifePreferences(null);
    hydrateTrackerSettings(null);
    hydrateTrackerSourceState(null);
    toast(t("config.loadFailed"));
  }
}
