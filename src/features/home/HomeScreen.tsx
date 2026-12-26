import { t } from "nsh/i18n";
import { mediaLayout } from "../../theme/media";
import { Image, Scroll, Text, View, signal, windowSize } from "nsh";
import { Button, Skeleton } from "nsh-shadcn";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { PosterTile } from "../../components/media/PosterTile";
import {
  buildEmbyImageUrl,
  formatPositionTicks,
  formatRuntimeTicks,
  type EmbyMediaItem,
} from "../../lib/emby/media";
import { activeLibraryViews, activeServer } from "../../lib/emby/store";
import {
  homeShelves,
  latestItems,
  nextUpItems,
  resumeItems,
  showHomeSkeleton,
} from "../media/store";

export interface HomeScreenProps {
  onOpenDetail: (itemId: string) => void;
  onSelectLibrary: (libraryId?: string) => void;
  onPlayItem: (item: EmbyMediaItem) => void;
}

export function HomeScreen(props: HomeScreenProps) {
  const heroIndex = signal(0);
  const srv = activeServer();
  const serverUrl = srv?.url ?? "";

  const heroHeight = () => Math.max(580, Math.round(windowSize().height * 0.62));

  const featuredItems = (): EmbyMediaItem[] => {
    const pool = [...resumeItems(), ...latestItems()];
    const seen = new Set<string>();
    const unique: EmbyMediaItem[] = [];
    for (const item of pool) {
      if (seen.has(item.Id)) continue;
      seen.add(item.Id);
      unique.push(item);
      if (unique.length >= 5) break;
    }
    return unique;
  };

  const activeHero = () => {
    const list = featuredItems();
    if (list.length === 0) return null;
    return list[heroIndex() % list.length] ?? list[0];
  };

  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ width: "100%" }} smoothWheel>
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showHomeSkeleton() ? (
          <View style={{ width: "100%", gap: 28 }}>
            <Skeleton style={{ height: heroHeight(), width: "100%" }} />
            <View class="px-8" style={{ flexDirection: "row", gap: 20 }}>
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
            </View>
          </View>
        ) : (
          <View style={{ width: "100%", gap: 36 }}>
            {activeHero() ? (
              (() => {
                const item = activeHero()!;
                const list = featuredItems();
                const backdropTag = item.BackdropImageTags?.[0];
                const primaryTag = item.ImageTags?.Primary;
                const backdropUrl = serverUrl
                  ? backdropTag
                    ? buildEmbyImageUrl(serverUrl, item.Id, "Backdrop", backdropTag, 1920)
                    : primaryTag
                      ? buildEmbyImageUrl(serverUrl, item.Id, "Primary", primaryTag, 1600)
                      : null
                  : null;
                const resumePos = item.UserData?.PlaybackPositionTicks;
                const metaParts: string[] = [];
                if (item.CommunityRating) metaParts.push(`★ ${item.CommunityRating.toFixed(1)}`);
                if (item.ProductionYear) metaParts.push(String(item.ProductionYear));
                const runtime = formatRuntimeTicks(item.RunTimeTicks);
                if (runtime) metaParts.push(runtime);
                if (item.Genres && item.Genres.length > 0) {
                  metaParts.push(item.Genres.slice(0, 3).join(" / "));
                }

                return (
                  <View
                    class="bg-background"
                    style={{
                      width: "100%",
                      height: heroHeight(),
                      position: "relative",
                      justifyContent: "flex-end",
                      overflow: "hidden",
                    }}
                  >
                    {backdropUrl ? (
                      <Image
                        src={backdropUrl}
                        class="object-cover"
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          right: 0,
                          bottom: 0,
                          opacity: 0.78,
                          maskImage:
                            "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.92) 48%, rgba(0,0,0,0.42) 78%, rgba(0,0,0,0) 100%)",
                        }}
                      />
                    ) : null}

                    <View
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundImage:
                          "linear-gradient(to right, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.2) 55%, rgba(0,0,0,0) 100%)",
                        maskImage:
                          "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.8) 65%, rgba(0,0,0,0) 100%)",
                      }}
                    />

                    <View
                      class="px-8 pb-12"
                      style={{
                        width: "100%",
                        flexDirection: "row",
                        alignItems: "flex-end",
                        justifyContent: "space-between",
                        gap: 24,
                      }}
                    >
                      <View style={{ maxWidth: 680, gap: 12 }}>
                        {metaParts.length > 0 ? (
                          <Text class="text-foreground/85" style={{ fontSize: 13 }}>
                            {metaParts.join("  ·  ")}
                          </Text>
                        ) : null}
                        <Text
                          class="text-foreground font-semibold"
                          style={{ fontSize: 46, lineHeight: 50 }}
                        >
                          {item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name}
                        </Text>
                        {item.Overview ? (
                          <Text
                            class="text-foreground/80 line-clamp-2"
                            style={{ fontSize: 14, lineHeight: 22 }}
                          >
                            {item.Overview}
                          </Text>
                        ) : null}

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 6 }}>
                          <Button
                            label={
                              resumePos && resumePos > 0
                                ? t("library.resumeAt", { time: formatPositionTicks(resumePos) })
                                : t("library.play")
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(item)}
                          />
                          <Button
                            label={t("library.details")}
                            icon="info"
                            variant="secondary"
                            onPress={() => props.onOpenDetail(item.Id)}
                          />
                        </View>
                      </View>

                      {list.length > 1 ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Button
                            icon="chevron-left"
                            variant="ghost"
                            size="icon-sm"
                            accessibilityLabel={t("library.prev")}
                            onPress={() =>
                              heroIndex.set((heroIndex() - 1 + list.length) % list.length)
                            }
                          />
                          <Text class="text-foreground/75" style={{ fontSize: 12 }}>
                            {(heroIndex() % list.length) + 1} / {list.length}
                          </Text>
                          <Button
                            icon="chevron-right"
                            variant="ghost"
                            size="icon-sm"
                            accessibilityLabel={t("library.next")}
                            onPress={() => heroIndex.set((heroIndex() + 1) % list.length)}
                          />
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })()
            ) : (
              <View class="px-8 pt-24 pb-12" style={{ gap: 8 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 22 }}>
                  {t("library.ready")}
                </Text>
                <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                  {t("library.empty")}
                </Text>
              </View>
            )}

            {resumeItems().length > 0 ? (
              <HorizontalShelf title={t("library.resume")} cardWidth={mediaLayout.poster.landscape}>
                {resumeItems().map((item) => (
                  <PosterTile
                    item={item}
                    serverUrl={serverUrl}
                    variant="landscape"
                    onOpen={props.onOpenDetail}
                  />
                ))}
              </HorizontalShelf>
            ) : null}

            {nextUpItems().length > 0 ? (
              <HorizontalShelf title={t("library.nextUp")} cardWidth={mediaLayout.poster.landscape}>
                {nextUpItems().map((item) => (
                  <PosterTile
                    item={item}
                    serverUrl={serverUrl}
                    variant="landscape"
                    onOpen={props.onOpenDetail}
                  />
                ))}
              </HorizontalShelf>
            ) : null}

            {activeLibraryViews().length > 0 ? (
              <HorizontalShelf title={t("library.mine")} cardWidth={mediaLayout.poster.library}>
                {activeLibraryViews().map((view) => {
                  const coverTag = view.ImageTags?.Primary;
                  const coverUrl =
                    serverUrl && coverTag
                      ? buildEmbyImageUrl(serverUrl, view.Id, "Primary", coverTag, 640)
                      : null;
                  return (
                    <View
                      onPress={() => props.onSelectLibrary(view.Id)}
                      style={{ width: mediaLayout.poster.library, gap: 8 }}
                    >
                      <View
                        class="rounded-md bg-card overflow-hidden"
                        style={{ width: mediaLayout.poster.library, height: 158, position: "relative" }}
                      >
                        {coverUrl ? (
                          <Image
                            src={coverUrl}
                            class="object-cover"
                            style={{ width: mediaLayout.poster.library, height: 158 }}
                          />
                        ) : (
                          <View
                            style={{
                              flex: 1,
                              alignItems: "center",
                              justifyContent: "center",
                              padding: 16,
                            }}
                          >
                            <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                              {view.Name}
                            </Text>
                          </View>
                        )}
                      </View>
                      <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: 13 }}>
                        {view.Name}
                      </Text>
                    </View>
                  );
                })}
              </HorizontalShelf>
            ) : null}

            {homeShelves().length > 0 ? (
              homeShelves().map((shelf) => (
                <HorizontalShelf
                  title={t("library.latest", { name: shelf.view.Name })}
                  action={
                    <Button
                      label={t("library.all")}
                      variant="ghost"
                      size="sm"
                      onPress={() => props.onSelectLibrary(shelf.view.Id)}
                    />
                  }
                >
                  {shelf.items.map((item) => (
                    <PosterTile
                      item={item}
                      serverUrl={serverUrl}
                      onOpen={props.onOpenDetail}
                    />
                  ))}
                </HorizontalShelf>
              ))
            ) : latestItems().length > 0 ? (
              <HorizontalShelf
                title={t("library.recent")}
                action={
                  <Button
                    label={t("library.browse")}
                    variant="ghost"
                    size="sm"
                    onPress={() => props.onSelectLibrary()}
                  />
                }
              >
                {latestItems().map((item) => (
                  <PosterTile
                    item={item}
                    serverUrl={serverUrl}
                    onOpen={props.onOpenDetail}
                  />
                ))}
              </HorizontalShelf>
            ) : null}
          </View>
        )}
      </View>
    </Scroll>
  );
}
