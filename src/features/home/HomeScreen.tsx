import { Image, Scroll, Text, View, signal } from "nsh";
import { Button, Skeleton } from "nsh-shadcn";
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
    <Scroll style={{ flex: 1 }}>
      <View class="bg-background" style={{ flex: 1, paddingBottom: 64 }}>
        {showHomeSkeleton() ? (
          <View style={{ gap: 28 }}>
            <Skeleton style={{ height: 500, width: "100%" }} />
            <View class="px-12" style={{ flexDirection: "row", gap: 20 }}>
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
              <Skeleton style={{ width: 180, height: 270 }} />
            </View>
          </View>
        ) : (
          <View style={{ gap: 38 }}>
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
                    class="bg-card"
                    style={{
                      height: 510,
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
                          opacity: 0.68,
                        }}
                      />
                    ) : null}

                    {/* Clean dark readability veil over lower & left hero region */}
                    <View
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 0,
                        backgroundColor: "rgba(9, 9, 11, 0.42)",
                      }}
                    />

                    <View
                      class="px-12 pb-12"
                      style={{
                        flexDirection: "row",
                        alignItems: "flex-end",
                        justifyContent: "space-between",
                        gap: 24,
                      }}
                    >
                      <View style={{ maxWidth: 680, gap: 12 }}>
                        {metaParts.length > 0 ? (
                          <Text class="text-foreground/80" style={{ fontSize: 13 }}>
                            {metaParts.join("  ·  ")}
                          </Text>
                        ) : null}
                        <Text
                          class="text-foreground font-semibold"
                          style={{ fontSize: 44, lineHeight: 48 }}
                        >
                          {item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name}
                        </Text>
                        {item.Overview ? (
                          <Text
                            class="text-foreground/75 line-clamp-2"
                            style={{ fontSize: 14, lineHeight: 22 }}
                          >
                            {item.Overview}
                          </Text>
                        ) : null}

                        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginTop: 6 }}>
                          <Button
                            label={
                              resumePos && resumePos > 0
                                ? `继续播放 · ${formatPositionTicks(resumePos)}`
                                : "立即播放"
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(item)}
                          />
                          <Button
                            label="查看详情"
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
                            accessibilityLabel="上一部推荐"
                            onPress={() =>
                              heroIndex.set((heroIndex() - 1 + list.length) % list.length)
                            }
                          />
                          <Text class="text-foreground/70" style={{ fontSize: 12 }}>
                            {(heroIndex() % list.length) + 1} / {list.length}
                          </Text>
                          <Button
                            icon="chevron-right"
                            variant="ghost"
                            size="icon-sm"
                            accessibilityLabel="下一部推荐"
                            onPress={() => heroIndex.set((heroIndex() + 1) % list.length)}
                          />
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })()
            ) : (
              <View class="px-12 pt-24 pb-12" style={{ gap: 8 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 22 }}>
                  媒体库已就绪
                </Text>
                <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                  当前服务器暂无正在观看或最近入库的影片，可前往媒体库浏览全部内容。
                </Text>
              </View>
            )}

            {resumeItems().length > 0 ? (
              <View class="px-12" style={{ gap: 14 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                  继续观看
                </Text>
                <Scroll horizontal>
                  <View style={{ flexDirection: "row", gap: 20 }}>
                    {resumeItems().map((item) => (
                      <PosterTile
                        item={item}
                        serverUrl={serverUrl}
                        variant="landscape"
                        onOpen={props.onOpenDetail}
                      />
                    ))}
                  </View>
                </Scroll>
              </View>
            ) : null}

            {nextUpItems().length > 0 ? (
              <View class="px-12" style={{ gap: 14 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                  下一集待播
                </Text>
                <Scroll horizontal>
                  <View style={{ flexDirection: "row", gap: 20 }}>
                    {nextUpItems().map((item) => (
                      <PosterTile
                        item={item}
                        serverUrl={serverUrl}
                        variant="landscape"
                        onOpen={props.onOpenDetail}
                      />
                    ))}
                  </View>
                </Scroll>
              </View>
            ) : null}

            {activeLibraryViews().length > 0 ? (
              <View class="px-12" style={{ gap: 12 }}>
                <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                  我的媒体库
                </Text>
                <Scroll horizontal>
                  <View style={{ flexDirection: "row", gap: 10 }}>
                    {activeLibraryViews().map((view) => (
                      <Button
                        label={view.Name}
                        variant="secondary"
                        size="sm"
                        onPress={() => props.onSelectLibrary(view.Id)}
                      />
                    ))}
                  </View>
                </Scroll>
              </View>
            ) : null}

            {homeShelves().length > 0 ? (
              homeShelves().map((shelf) => (
                <View class="px-12" style={{ gap: 14 }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                      最新 · {shelf.view.Name}
                    </Text>
                    <Button
                      label="查看全部"
                      icon="chevron-right"
                      variant="ghost"
                      size="sm"
                      onPress={() => props.onSelectLibrary(shelf.view.Id)}
                    />
                  </View>
                  <Scroll horizontal>
                    <View style={{ flexDirection: "row", gap: 20 }}>
                      {shelf.items.map((item) => (
                        <PosterTile
                          item={item}
                          serverUrl={serverUrl}
                          onOpen={props.onOpenDetail}
                        />
                      ))}
                    </View>
                  </Scroll>
                </View>
              ))
            ) : latestItems().length > 0 ? (
              <View class="px-12" style={{ gap: 14 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                    最近入库
                  </Text>
                  <Button
                    label="浏览全部媒体库"
                    icon="chevron-right"
                    variant="ghost"
                    size="sm"
                    onPress={() => props.onSelectLibrary()}
                  />
                </View>
                <Scroll horizontal>
                  <View style={{ flexDirection: "row", gap: 20 }}>
                    {latestItems().map((item) => (
                      <PosterTile
                        item={item}
                        serverUrl={serverUrl}
                        onOpen={props.onOpenDetail}
                      />
                    ))}
                  </View>
                </Scroll>
              </View>
            ) : null}
          </View>
        )}
      </View>
    </Scroll>
  );
}
