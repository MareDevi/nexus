import type { TranslationKey } from "nsh/i18n";
import type { ButtonProps } from "nsh-shadcn";

export type SettingsCategoryId =
  | "appearance"
  | "general"
  | "playback"
  | "connect"
  | "system";

export type SettingsSectionId =
  | "theme-colors"
  | "typography"
  | "language-motion"
  | "library"
  | "shortcuts"
  | "playback-behavior"
  | "subtitle-kernel"
  | "danmaku"
  | "shaders"
  | "rife"
  | "servers"
  | "trackers"
  | "diagnostics"
  | "about";

export type SettingsInitialSectionInput =
  | SettingsSectionId
  | "appearance"
  | "general"
  | "playback";

export interface SettingsSectionMeta {
  readonly id: SettingsSectionId;
  readonly labelKey: TranslationKey;
  readonly descKey: TranslationKey;
}

export interface SettingsCategoryMeta {
  readonly id: SettingsCategoryId;
  readonly labelKey: TranslationKey;
  readonly icon: ButtonProps["icon"];
  readonly sections: readonly SettingsSectionMeta[];
}

export const SETTINGS_CATEGORIES: readonly SettingsCategoryMeta[] = [
  {
    id: "appearance",
    labelKey: "settings.catAppearance",
    icon: "settings-2",
    sections: [
      {
        id: "theme-colors",
        labelKey: "settings.navThemeColors",
        descKey: "settings.subDescThemeColors",
      },
      {
        id: "typography",
        labelKey: "settings.navTypography",
        descKey: "settings.subDescTypography",
      },
    ],
  },
  {
    id: "general",
    labelKey: "settings.catGeneral",
    icon: "settings",
    sections: [
      {
        id: "language-motion",
        labelKey: "settings.navLanguageMotion",
        descKey: "settings.subDescLanguageMotion",
      },
      {
        id: "library",
        labelKey: "settings.navLibrary",
        descKey: "settings.subDescLibrary",
      },
      {
        id: "shortcuts",
        labelKey: "settings.navShortcuts",
        descKey: "settings.subDescShortcuts",
      },
    ],
  },
  {
    id: "playback",
    labelKey: "settings.catPlayback",
    icon: "audio-waveform",
    sections: [
      {
        id: "playback-behavior",
        labelKey: "settings.navPlaybackBehavior",
        descKey: "settings.subDescPlaybackBehavior",
      },
      {
        id: "subtitle-kernel",
        labelKey: "settings.navSubtitleKernel",
        descKey: "settings.subDescSubtitleKernel",
      },
      {
        id: "danmaku",
        labelKey: "settings.navDanmaku",
        descKey: "settings.subDescDanmaku",
      },
      {
        id: "shaders",
        labelKey: "settings.navShaders",
        descKey: "settings.subDescShaders",
      },
      {
        id: "rife",
        labelKey: "settings.navRife",
        descKey: "settings.subDescRife",
      },
    ],
  },
  {
    id: "connect",
    labelKey: "settings.catConnect",
    icon: "cloud",
    sections: [
      {
        id: "servers",
        labelKey: "settings.navServers",
        descKey: "settings.subDescServers",
      },
      {
        id: "trackers",
        labelKey: "settings.navTrackers",
        descKey: "settings.subDescTrackers",
      },
    ],
  },
  {
    id: "system",
    labelKey: "settings.catSystem",
    icon: "terminal",
    sections: [
      {
        id: "diagnostics",
        labelKey: "settings.navDiagnostics",
        descKey: "settings.subDescDiagnostics",
      },
      {
        id: "about",
        labelKey: "settings.navAbout",
        descKey: "settings.subDescAbout",
      },
    ],
  },
];

const LEGACY_MAP: Record<string, SettingsSectionId> = {
  appearance: "theme-colors",
  general: "language-motion",
  playback: "playback-behavior",
};

const ALL_SECTION_IDS = new Set<SettingsSectionId>(
  SETTINGS_CATEGORIES.flatMap((c) => c.sections.map((s) => s.id)),
);

export function resolveInitialSettingsSection(
  initial?: SettingsInitialSectionInput | string,
): SettingsSectionId {
  if (!initial) return "theme-colors";
  if (initial in LEGACY_MAP) return LEGACY_MAP[initial]!;
  if (ALL_SECTION_IDS.has(initial as SettingsSectionId)) {
    return initial as SettingsSectionId;
  }
  return "theme-colors";
}

export function categoryForSection(sectionId: SettingsSectionId): SettingsCategoryId {
  for (const cat of SETTINGS_CATEGORIES) {
    if (cat.sections.some((s) => s.id === sectionId)) {
      return cat.id;
    }
  }
  return "appearance";
}

export function findCategoryMeta(categoryId: SettingsCategoryId): SettingsCategoryMeta {
  return SETTINGS_CATEGORIES.find((c) => c.id === categoryId) ?? SETTINGS_CATEGORIES[0];
}

export function sectionsForCategory(categoryId: SettingsCategoryId): readonly SettingsSectionMeta[] {
  return findCategoryMeta(categoryId).sections;
}

export function findSectionMeta(sectionId: SettingsSectionId): SettingsSectionMeta {
  for (const cat of SETTINGS_CATEGORIES) {
    const found = cat.sections.find((s) => s.id === sectionId);
    if (found) return found;
  }
  return SETTINGS_CATEGORIES[0].sections[0];
}
