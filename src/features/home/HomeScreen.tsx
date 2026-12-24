import { Image, Scroll, Text, View } from "nsh";
import { Button, Separator, Skeleton } from "nsh-shadcn";
import { PosterTile } from "../../components/media/PosterTile";
import {
  buildEmbyImageUrl,
  formatPositionTicks,
  formatRuntimeTicks,
  type EmbyMediaItem,
} from "../../lib/emby/media";
import { activeServer } from "../../lib/emby/store";
import { latestItems, resumeItems, showHomeSkeleton } from "../media/store";

export interface HomeScreenProps {
  onOpenDetail: (itemId: string) => void;
  onOpenLibrary: () => void;
  onPlayItem: (item: EmbyMediaItem) => void;
}

export function HomeScreen(props: HomeScreenProps) {
  const srv = activeServer();
  const serverUrl = srv?.url ?? "";

  const heroItem = () => resumeItems()[0] ?? latestItems()[0] ?? null;

  return (
    <Scroll style={{ flex: 1 }}>
      <View class="bg-background" style={{ flex: 1, paddingBottom: 40 }}>
        {showHomeSkeleton() ? (
          <View class="px-12 py-10" style={{ gap: 24 }}>
            <Skeleton style={{ height: 280, width: "100%" }} />
            <View style={{ flexDirection: "row", gap: 16 }}>
              <Skeleton style={{ width: 152, height: 224 }} />
              <Skeleton style={{ width: 152, height: 224 }} />
              <Skeleton style={{ width: 152, height: 224 }} />
              <Skeleton style={{ width: 152, height: 224 }} />
              <Skeleton style={{ width: 152, height: 224 }} />
            </View>
          </View>
        ) : (
          <View style={{ gap: 32 }}>
            {heroItem() ? (
              (() => {
                const item = heroItem()!;
                const backdropTag = item.BackdropImageTags?.[0];
                const backdropUrl =
                  serverUrl && backdropTag
                    ? buildEmbyImageUrl(serverUrl, item.Id, "Backdrop", backdropTag, 1440)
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
                    class="border-b border-border bg-card"
                    style={{
                      minHeight: 340,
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
                          opacity: 0.32,
                        }}
                      />
                    ) : null}

                    <View class="px-12 py-10" style={{ maxWidth: 680, gap: 10 }}>
                      {metaParts.length > 0 ? (
                        <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                          {metaParts.join("  ·  ")}
                        </Text>
                      ) : null}
                      <Text
                        class="text-foreground font-semibold"
                        style={{ fontSize: 38, lineHeight: 42 }}
                      >
                        {item.SeriesName ? `${item.SeriesName} · ${item.Name}` : item.Name}
                      </Text>
                      {item.Overview ? (
                        <Text
                          class="text-muted-foreground line-clamp-2"
                          style={{ fontSize: 13, lineHeight: 20 }}
                        >
                          {item.Overview}
                        </Text>
                      ) : null}

                      <View style={{ flexDirection: "row", gap: 12, marginTop: 6 }}>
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
                          variant="ghost"
                          onPress={() => props.onOpenDetail(item.Id)}
                        />
                      </View>
                    </View>
                  </View>
                );
              })()
            ) : (
              <View class="px-12 py-14 border-b border-border" style={{ gap: 8 }}>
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
                <Text class="text-foreground font-semibold" style={{ fontSize: 15 }}>
                  继续观看
                </Text>
                <Scroll horizontal>
                  <View style={{ flexDirection: "row", gap: 16 }}>
                    {resumeItems().map((item) => (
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

            {resumeItems().length > 0 && latestItems().length > 0 ? (
              <View class="px-12">
                <Separator />
              </View>
            ) : null}

            {latestItems().length > 0 ? (
              <View class="px-12" style={{ gap: 14 }}>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <Text class="text-foreground font-semibold" style={{ fontSize: 15 }}>
                    最近入库
                  </Text>
                  <Button
                    label="浏览全部媒体库"
                    icon="chevron-right"
                    variant="ghost"
                    size="sm"
                    onPress={props.onOpenLibrary}
                  />
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 18 }}>
                  {latestItems().map((item) => (
                    <PosterTile
                      item={item}
                      serverUrl={serverUrl}
                      onOpen={props.onOpenDetail}
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        )}
      </View>
    </Scroll>
  );
}
