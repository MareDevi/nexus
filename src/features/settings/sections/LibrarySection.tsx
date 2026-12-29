import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Input, Switch, toast } from "nsh-shadcn";
import {
  activeHiddenHomeLibraryIds,
  multiServerBrowseEnabled,
  setHomeLibraryVisible,
  setMultiServerBrowseEnabled,
  setTmdbEnrichmentEnabled,
  showAllHomeLibraries,
  tmdbEnrichmentEnabled,
} from "../../../lib/config";
import { hasTmdbApiKey, saveTmdbApiKey } from "../../../lib/metadata/tmdb";
import { collections } from "../../media/catalog";
import { homeShelves, loadHomeFeed } from "../../media/store";

export function LibrarySection() {
  const tmdbKeyDraft = signal("");
  const tmdbKeySaved = signal(hasTmdbApiKey());

  function handleSaveTmdbKey() {
    const trimmed = tmdbKeyDraft().trim();
    if (!trimmed) return;
    if (saveTmdbApiKey(trimmed)) {
      tmdbKeyDraft.set("");
      tmdbKeySaved.set(true);
      toast(t("library.tmdbKeySavedToast"));
    } else {
      toast(t("library.tmdbKeySaveFailedToast"));
    }
  }

  function handleClearTmdbKey() {
    if (saveTmdbApiKey("")) {
      tmdbKeyDraft.set("");
      tmdbKeySaved.set(false);
      toast(t("library.tmdbKeyClearedToast"));
    } else {
      toast(t("library.tmdbKeySaveFailedToast"));
    }
  }

  return (
    <View class="gap-6">
      <View class="flex-row items-start justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-foreground font-semibold text-xl">{t("settings.navLibrary")}</Text>
          <Text class="text-muted-foreground text-xs">{t("settings.libraryDescription")}</Text>
        </View>
        {activeHiddenHomeLibraryIds().size > 0 ? (
          <Button
            label={t("library.showAllShelves")}
            variant="outline"
            size="sm"
            onPress={() => {
              showAllHomeLibraries();
              void loadHomeFeed(true);
            }}
          />
        ) : null}
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground font-semibold text-sm">
              {t("library.multiServerBrowseTitle")}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {t("library.multiServerBrowseHint")}
            </Text>
          </View>
          <Switch
            checked={multiServerBrowseEnabled()}
            size="sm"
            accessibilityLabel={t("library.multiServerBrowseTitle")}
            onCheckedChange={(e) => {
              if (setMultiServerBrowseEnabled(e.checked)) {
                void loadHomeFeed(true);
              }
            }}
          />
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="flex-row items-center justify-between gap-4">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text class="text-foreground font-semibold text-sm">
                {t("library.tmdbTitle")}
              </Text>
              <Badge
                class="rounded-sm"
                label={tmdbKeySaved() ? t("library.tmdbKeySaved") : t("library.tmdbKeyNotSet")}
                variant={tmdbKeySaved() ? "default" : "secondary"}
              />
            </View>
            <Text class="text-muted-foreground text-xs">
              {t("library.tmdbHint")}
            </Text>
          </View>
          <Switch
            checked={tmdbEnrichmentEnabled()}
            size="sm"
            accessibilityLabel={t("library.tmdbToggleLabel")}
            onCheckedChange={(e) => {
              setTmdbEnrichmentEnabled(e.checked);
            }}
          />
        </View>

        <View class="flex-row items-end gap-2.5">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-muted-foreground text-xs">{t("library.tmdbApiKeyLabel")}</Text>
            <Input
              value={tmdbKeyDraft()}
              type="password"
              placeholder={t("library.tmdbApiKeyPlaceholder")}
              onChange={(e) => tmdbKeyDraft.set(e.value)}
            />
          </View>
          <Button
            label={t("library.tmdbSaveKey")}
            size="sm"
            variant="outline"
            disabled={!tmdbKeyDraft().trim()}
            onPress={handleSaveTmdbKey}
          />
          {tmdbKeySaved() ? (
            <Button
              label={t("library.tmdbClearKey")}
              size="sm"
              variant="outline"
              onPress={handleClearTmdbKey}
            />
          ) : null}
        </View>
      </View>

      <View class="border-t border-border/70 pt-5 gap-3">
        <View class="gap-0.5">
          <Text class="text-foreground font-semibold text-sm">{t("library.homeShelvesTitle")}</Text>
          <Text class="text-muted-foreground text-xs">{t("library.homeShelvesHint")}</Text>
        </View>

        {collections().length === 0 ? (
          <Text class="text-muted-foreground text-xs py-4">{t("library.homeShelvesEmpty")}</Text>
        ) : (
          <View class="gap-1">
            {collections().map((view) => {
              const visible = () => !activeHiddenHomeLibraryIds().has(view.id);
              return (
                <View class="flex-row items-center justify-between gap-4 py-2.5 border-b border-border/50">
                  <Text class="text-foreground text-sm flex-1 min-w-0 line-clamp-1">{view.title}</Text>
                  <Switch
                    checked={visible()}
                    size="sm"
                    accessibilityLabel={view.title}
                    onCheckedChange={(e) => {
                      setHomeLibraryVisible(view.id, e.checked);
                      if (e.checked && !homeShelves().some((s) => s.view.Id === view.id)) {
                        void loadHomeFeed(true);
                      }
                    }}
                  />
                </View>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );
}
