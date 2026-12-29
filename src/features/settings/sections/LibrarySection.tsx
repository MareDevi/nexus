import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Switch } from "nsh-shadcn";
import {
  activeHiddenHomeLibraryIds,
  multiServerBrowseEnabled,
  setHomeLibraryVisible,
  setMultiServerBrowseEnabled,
  showAllHomeLibraries,
} from "../../../lib/config";
import { collections } from "../../media/catalog";
import { homeShelves, loadHomeFeed } from "../../media/store";

export function LibrarySection() {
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
