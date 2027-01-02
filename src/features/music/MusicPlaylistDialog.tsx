import { Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Input, Spinner } from "nsh-shadcn";
import { MotionDialog } from "../../components/MotionDialog";
import { uiLayout } from "../../theme/layout";
import { dialogPanelMotion, transition } from "../../theme/motion";
import type { MusicPlaylist } from "../../lib/mediabrowser/music";

export interface MusicPlaylistDialogProps {
  open: boolean;
  playlists: MusicPlaylist[];
  creating?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onSelectPlaylist: (playlistId: string) => void;
  onCreatePlaylist: (name: string) => void | Promise<void>;
  onClose: () => void;
}

export function MusicPlaylistDialog(props: MusicPlaylistDialogProps) {
  const panelMotion = dialogPanelMotion(() => props.open);
  const newName = signal("");

  function submitNewPlaylist() {
    const name = newName().trim();
    if (!name || props.creating || props.loading) return;
    newName.set("");
    void props.onCreatePlaylist(name);
  }

  return (
    <MotionDialog
      open={props.open}
      label={t("music.playlistDialogTitle")}
      description={t("music.playlistDialogDescription")}
      onOpenChange={(next) => {
        if (!next) {
          newName.set("");
          props.onClose();
        }
      }}
    >
      <View
        class="w-full gap-4 rounded-xl border border-border bg-background p-6 shadow-lg text-foreground"
        style={{
          ...panelMotion.style(),
          maxWidth: uiLayout.music.playlistDialog.maxWidth,
          pointerEvents: "auto",
        }}
      >
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-lg font-semibold text-foreground">
              {t("music.playlistDialogTitle")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("music.playlistDialogDescription")}
            </Text>
          </View>
          <Button
            style={transition()}
            icon="x"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("common.close")}
            onPress={props.onClose}
          />
        </View>

        {props.error ? (
          <View class="flex-row items-center gap-2">
            <Text class="flex-1 min-w-0 text-xs text-destructive">{props.error}</Text>
            {props.onRetry ? (
              <Button
                style={transition()}
                label={t("music.retry")}
                variant="outline"
                size="sm"
                onPress={props.onRetry}
              />
            ) : null}
          </View>
        ) : null}

        <View class="gap-2">
          <Text class="text-xs font-medium text-muted-foreground">{t("music.playlists")}</Text>
          {props.loading ? (
            <View class="flex-row items-center justify-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-4 py-6">
              <Spinner />
              <Text class="text-xs text-muted-foreground">{t("music.loading")}</Text>
            </View>
          ) : props.playlists.length === 0 ? (
            <View class="items-center justify-center rounded-lg border border-border/70 bg-muted/20 px-4 py-6">
              <Text class="text-xs text-muted-foreground">{t("music.noPlaylists")}</Text>
            </View>
          ) : (
            <Scroll style={{ maxHeight: uiLayout.music.playlistDialog.maxListHeight }} smoothWheel>
              <View class="gap-1.5 pr-1">
                {props.playlists.map((playlist) => (
                  <View
                    class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5 hover:bg-secondary/60"
                    style={transition()}
                    role="button"
                    accessibilityLabel={playlist.Name}
                    onPress={() => {
                      if (props.loading || props.creating) return;
                      props.onSelectPlaylist(playlist.Id);
                    }}
                  >
                    <Text class="flex-1 min-w-0 text-sm font-medium text-foreground line-clamp-1">
                      {playlist.Name}
                    </Text>
                    {typeof playlist.ChildCount === "number" ? (
                      <Text class="shrink-0 tabular-nums text-xs text-muted-foreground">
                        {t("music.playlistTracks", { count: playlist.ChildCount })}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
            </Scroll>
          )}
        </View>

        <View class="gap-2 border-t border-border/70 pt-4">
          <Text class="text-xs font-medium text-muted-foreground">{t("music.newPlaylist")}</Text>
          <View class="flex-row items-center gap-2">
            <View class="flex-1 min-w-0">
              <Input
                value={newName()}
                placeholder={t("music.newPlaylistPlaceholder")}
                accessibilityLabel={t("music.newPlaylistPlaceholder")}
                disabled={Boolean(props.creating) || Boolean(props.loading)}
                onSubmit={submitNewPlaylist}
                onChange={(event) => newName.set(event.value)}
              />
            </View>
            <Button
              style={transition()}
              label={
                props.creating ? t("music.creatingPlaylist") : t("music.createPlaylist")
              }
              icon="plus"
              variant="default"
              size="sm"
              disabled={
                newName().trim().length === 0 ||
                Boolean(props.creating) ||
                Boolean(props.loading)
              }
              onPress={submitNewPlaylist}
            />
          </View>
        </View>
      </View>
    </MotionDialog>
  );
}
