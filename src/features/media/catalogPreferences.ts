import { signal } from "nsh";
import { StateStore } from "nexus-native";
import {
  dedupeCategories,
  isSmartCategory,
  type SmartCategory,
} from "./classification";

export const CLASSIFICATION_OVERRIDES_SETTING_KEY = "library.classification_overrides";

export interface ClassificationOverridesSnapshot {
  manual: Record<string, SmartCategory[]>;
  libraryMappings: Record<string, SmartCategory[]>;
}

export const manualCategoryOverrides = signal<Record<string, SmartCategory[]>>({});
export const libraryCategoryMappings = signal<Record<string, SmartCategory[]>>({});

function sanitizeCategoryMap(raw: unknown): Record<string, SmartCategory[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, SmartCategory[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !Array.isArray(value)) continue;
    const valid = dedupeCategories(value.filter(isSmartCategory));
    if (valid.length > 0) {
      out[key] = valid;
    }
  }
  return out;
}

export function snapshotClassificationOverrides(): ClassificationOverridesSnapshot {
  return {
    manual: { ...manualCategoryOverrides() },
    libraryMappings: { ...libraryCategoryMappings() },
  };
}

export function hydrateClassificationOverrides(
  raw?: Partial<ClassificationOverridesSnapshot> | null,
): void {
  if (!raw || typeof raw !== "object") {
    manualCategoryOverrides.set({});
    libraryCategoryMappings.set({});
    return;
  }
  manualCategoryOverrides.set(sanitizeCategoryMap(raw.manual));
  libraryCategoryMappings.set(sanitizeCategoryMap(raw.libraryMappings));
}

function persistClassificationOverrides(): boolean {
  return StateStore.setSetting(
    "global",
    CLASSIFICATION_OVERRIDES_SETTING_KEY,
    JSON.stringify(snapshotClassificationOverrides()),
  );
}

export function libraryMappingKey(sourceId: string, libraryId: string): string {
  return `${sourceId}:${libraryId}`;
}

export function setManualWorkCategories(
  workKey: string,
  categories: readonly SmartCategory[],
): boolean {
  const cleanKey = workKey.trim();
  if (!cleanKey) return false;
  const cleaned = dedupeCategories(categories);
  const prev = manualCategoryOverrides();
  const next = { ...prev };
  if (cleaned.length === 0) {
    delete next[cleanKey];
  } else {
    next[cleanKey] = cleaned;
  }
  manualCategoryOverrides.set(next);
  if (!persistClassificationOverrides()) {
    manualCategoryOverrides.set(prev);
    return false;
  }
  return true;
}

export function clearManualWorkCategories(workKey: string): boolean {
  const cleanKey = workKey.trim();
  if (!cleanKey) return false;
  const prev = manualCategoryOverrides();
  if (!(cleanKey in prev)) return true;
  const next = { ...prev };
  delete next[cleanKey];
  manualCategoryOverrides.set(next);
  if (!persistClassificationOverrides()) {
    manualCategoryOverrides.set(prev);
    return false;
  }
  return true;
}

export function setLibraryCategoryMapping(
  sourceId: string,
  libraryId: string,
  categories: readonly SmartCategory[],
): boolean {
  const key = libraryMappingKey(sourceId, libraryId);
  const cleaned = dedupeCategories(categories);
  const prev = libraryCategoryMappings();
  const next = { ...prev };
  if (cleaned.length === 0) {
    delete next[key];
  } else {
    next[key] = cleaned;
  }
  libraryCategoryMappings.set(next);
  if (!persistClassificationOverrides()) {
    libraryCategoryMappings.set(prev);
    return false;
  }
  return true;
}
