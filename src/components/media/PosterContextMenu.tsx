import { popupTransition, reducedMotion } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Text, type JSX } from "nsh";
import { ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import type { MediaCard } from "../../sources/catalog";
import { formatPlaybackClock } from "../../features/player/store";
import {
  removeResumeItem,
  toggleCardFavorite,
  toggleCardPlayed,
} from "../../features/media/store";

export interface PosterContextMenuProps {
  item: MediaCard;
  section?: string;
  showRemoveFromResume?: boolean;
  onOpenDetail: (itemId: string, section?: string) => void;
  onPlayItem?: (itemId: string) => void;
  children: JSX.Element;
}

const menuItemClass =
  "px-2.5 py-1.5 rounded-sm text-sm text-popover-foreground hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground";
const destructiveItemClass =
  "px-2.5 py-1.5 rounded-sm text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10";

export function PosterContextMenu(props: PosterContextMenuProps) {
  return (
    <ContextMenu
      popupClass="min-w-48 rounded-md border border-border bg-popover p-1 shadow-md"
      popupStyle={popupTransition(true)}
      popupStartingClass={reducedMotion() ? null : "opacity-0"}
      popupEndingStyle={reducedMotion() ? {} : { ...popupTransition(false), opacity: 0 }}
      trigger={props.children}
    >
      {props.onPlayItem ? (
        <MenuItem class={menuItemClass} onSelect={() => props.onPlayItem?.(props.item.id)}>
          <Text class="text-sm text-popover-foreground">
            {props.item.resumeSeconds && props.item.resumeSeconds > 0
              ? t("library.resumeAt", { time: formatPlaybackClock(props.item.resumeSeconds) })
              : t("library.play")}
          </Text>
        </MenuItem>
      ) : null}
      <MenuItem
        class={menuItemClass}
        onSelect={() => props.onOpenDetail(props.item.id, props.section)}
      >
        <Text class="text-sm text-popover-foreground">{t("library.details")}</Text>
      </MenuItem>
      <MenuSeparator class="my-1 h-px bg-border" />
      <MenuItem
        class={menuItemClass}
        onSelect={() => void toggleCardPlayed(props.item.id, !props.item.isPlayed)}
      >
        <Text class="text-sm text-popover-foreground">
          {props.item.isPlayed ? t("library.markUnplayed") : t("library.markPlayed")}
        </Text>
      </MenuItem>
      <MenuItem
        class={menuItemClass}
        onSelect={() => void toggleCardFavorite(props.item.id, !props.item.isFavorite)}
      >
        <Text class="text-sm text-popover-foreground">
          {props.item.isFavorite ? t("library.removeFromFavorites") : t("library.addToFavorites")}
        </Text>
      </MenuItem>
      {props.showRemoveFromResume ? (
        <MenuSeparator class="my-1 h-px bg-border" />
      ) : null}
      {props.showRemoveFromResume ? (
        <MenuItem
          destructive
          class={destructiveItemClass}
          onSelect={() => void removeResumeItem(props.item.id)}
        >
          <Text class="text-sm text-destructive">{t("library.removeFromResume")}</Text>
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}
