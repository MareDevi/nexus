import { popupTransition, reducedMotion } from "../../theme/motion";
import { t } from "nsh/i18n";
import { Text, type JSX } from "nsh";
import { ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import type { MediaCard, MergedWorkSource, SourceIdentity } from "../../sources/catalog";
import type { PosterPair, PosterRoute } from "./posterMotion";
import { formatPlaybackClock } from "../../features/player/store";
import { getMediaBrowserFlavor } from "../../lib/mediabrowser/flavors";
import { resolveCardPrimaryItemId, resolveCardPrimarySource } from "../../features/search/aggregate";
import {
  removeResumeItem,
  toggleCardFavorite,
  toggleCardPlayed,
} from "../../features/media/store";

export interface PosterContextMenuProps {
  item: MediaCard | (() => MediaCard);
  section?: string;
  showRemoveFromResume?: boolean;
  onOpenDetail: (
    itemId: string,
    section?: string,
    poster?: PosterPair,
    route?: PosterRoute,
    targetSource?: SourceIdentity,
    mergedSources?: MergedWorkSource[],
  ) => void;
  onPlayItem?: (itemId: string, targetSource?: SourceIdentity) => void;
  children: JSX.Element;
}

const menuItemClass =
  "px-2 py-1.5 rounded-sm text-sm text-popover-foreground hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground";
const destructiveItemClass =
  "px-2 py-1.5 rounded-sm text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10";

export function PosterContextMenu(props: PosterContextMenuProps) {
  const getItem = (): MediaCard => (typeof props.item === "function" ? props.item() : props.item);
  const source = () => resolveCardPrimarySource(getItem());
  const canHideFromResume = () =>
    getMediaBrowserFlavor(source()?.serverKind ?? "emby").supportsHideFromResume;
  return (
    <ContextMenu
      popupClass="min-w-48 rounded-lg border border-border bg-popover p-1 shadow-md"
      popupStyle={popupTransition(true)}
      popupStartingClass={reducedMotion() ? null : "opacity-0"}
      popupEndingStyle={reducedMotion() ? {} : { ...popupTransition(false), opacity: 0 }}
      trigger={props.children}
    >
      {props.onPlayItem ? (
        <MenuItem
          class={menuItemClass}
          onSelect={() => props.onPlayItem?.(resolveCardPrimaryItemId(getItem()), source())}
        >
          <Text class="text-sm text-popover-foreground">
            {(() => {
              const resume = getItem().resumeSeconds;
              return resume && resume > 0
                ? t("library.resumeAt", { time: formatPlaybackClock(resume) })
                : t("library.play");
            })()}
          </Text>
        </MenuItem>
      ) : null}
      <MenuItem
        class={menuItemClass}
        onSelect={() => {
          const item = getItem();
          props.onOpenDetail(
            resolveCardPrimaryItemId(item),
            props.section,
            undefined,
            undefined,
            source(),
            item.mergedSources,
          );
        }}
      >
        <Text class="text-sm text-popover-foreground">{t("library.details")}</Text>
      </MenuItem>
      <MenuSeparator class="my-1 h-px bg-border" />
      <MenuItem
        class={menuItemClass}
        onSelect={() => {
          const item = getItem();
          void toggleCardPlayed(resolveCardPrimaryItemId(item), !item.isPlayed, source());
        }}
      >
        <Text class="text-sm text-popover-foreground">
          {getItem().isPlayed ? t("library.markUnplayed") : t("library.markPlayed")}
        </Text>
      </MenuItem>
      <MenuItem
        class={menuItemClass}
        onSelect={() => {
          const item = getItem();
          void toggleCardFavorite(resolveCardPrimaryItemId(item), !item.isFavorite, source());
        }}
      >
        <Text class="text-sm text-popover-foreground">
          {getItem().isFavorite ? t("library.removeFromFavorites") : t("library.addToFavorites")}
        </Text>
      </MenuItem>
      {props.showRemoveFromResume && canHideFromResume() ? (
        <MenuSeparator class="my-1 h-px bg-border" />
      ) : null}
      {props.showRemoveFromResume && canHideFromResume() ? (
        <MenuItem
          destructive
          class={destructiveItemClass}
          onSelect={() => void removeResumeItem(resolveCardPrimaryItemId(getItem()), source())}
        >
          <Text class="text-sm text-destructive">{t("library.removeFromResume")}</Text>
        </MenuItem>
      ) : null}
    </ContextMenu>
  );
}
