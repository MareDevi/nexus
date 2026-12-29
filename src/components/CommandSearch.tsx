import { MotionDialog } from "./MotionDialog";
import { dialogPanelMotion } from "../theme/motion";
import { t } from "nsh/i18n";
import { effect, keymap, View } from "nsh";
import { Command, type CommandItem } from "nsh-shadcn";
import { cancelGlobalSearch, runGlobalSearch, searchResults, searchState } from "../features/media/store";

export interface CommandSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectMedia: (itemId: string) => void;
  onOpenSettings: () => void;
  onOpenConnect: () => void;
}

export function CommandSearch(props: CommandSearchProps) {
  const panelMotion = dialogPanelMotion(() => props.open);

  function changeOpen(open: boolean) {
    if (!open) cancelGlobalSearch();
    props.onOpenChange(open);
  }

  effect(() => {
    if (!props.open) return;
    return keymap.bind("escape", () => changeOpen(false), { when: "always", overFocused: true });
  });

  const items = (): CommandItem[] => {
    const results = searchResults();
    const mediaItems: CommandItem[] = results?.items.map((item) => ({
      keywords: [results.query],
      id: `media:${item.id}`,
      label: item.year ? `${item.title} (${item.year})` : item.title,
      group: t(`library.${item.kind}`),
    })) ?? [];

    const actions: CommandItem[] = [
      {
        id: "action:settings",
        label: t("library.settings"),
        icon: "settings",
        shortcut: "⌘,",
        group: t("library.actions"),
      },
      {
        id: "action:connect",
        label: t("library.manage"),
        icon: "cloud",
        group: t("library.actions"),
      },
    ];

    return [...mediaItems, ...actions];
  };

  return (
    <MotionDialog open={props.open} label={t("common.search")} onOpenChange={changeOpen}>
      <View
        class="w-full rounded-xl border border-border bg-background shadow-lg overflow-hidden text-foreground sm:max-w-xl"
        style={panelMotion.style()}
      >
        <Command
          items={items()}
          placeholder={t("library.search")}
          empty={searchState() === "loading" ? t("library.searching") :
            searchState() === "failed" ? t("library.searchFailed") :
            t("library.noResults")}
          autoFocus
          onQueryChange={(e) => runGlobalSearch(e.query)}
          onSelect={(e) => {
            if (e.id.startsWith("media:") &&
                !searchResults()?.items.some((item) => e.id === `media:${item.id}`)) return;
            changeOpen(false);
            if (e.id === "action:settings") {
              props.onOpenSettings();
            } else if (e.id === "action:connect") {
              props.onOpenConnect();
            } else if (e.id.startsWith("media:")) {
              props.onSelectMedia(e.id.slice("media:".length));
            }
          }}
        />
      </View>
    </MotionDialog>
  );
}
