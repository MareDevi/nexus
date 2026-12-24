import { Image, Scroll, Text, View, signal } from "nsh";
import {
  Button,
  Select,
  Separator,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "nsh-shadcn";
import {
  buildEmbyImageUrl,
  formatBitrateMbps,
  formatFileSizeBytes,
  formatPositionTicks,
  formatRuntimeTicks,
  type EmbyMediaItem,
} from "../../lib/emby/media";
import { activeServer } from "../../lib/emby/store";
import {
  detailEpisodes,
  detailItem,
  showDetailSkeleton,
  toggleDetailFavorite,
  toggleDetailPlayed,
} from "../media/store";

export interface DetailScreenProps {
  onBack: () => void;
  onPlayItem: (
    item: EmbyMediaItem,
    selection?: { sourceId?: string; audioIndex?: number; subtitleIndex?: number; fromStart?: boolean },
  ) => void;
}

export function DetailScreen(props: DetailScreenProps) {
  const selectedSourceId = signal<string | null>(null);
  const selectedAudioIdx = signal<string | null>(null);
  const selectedSubIdx = signal<string | null>(null);
  const selectedSeason = signal<number | null>(null);

  const srv = activeServer();
  const serverUrl = srv?.url ?? "";

  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ width: "100%" }} smoothWheel>
      <View class="bg-background" style={{ width: "100%", paddingBottom: 48 }}>
        <View
          class="px-8 py-4"
          style={{
            width: "100%",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Button
            label="返回"
            icon="chevron-left"
            variant="ghost"
            size="sm"
            onPress={props.onBack}
          />
        </View>

        {showDetailSkeleton() || !detailItem() ? (
          <View class="px-12 py-6" style={{ gap: 20 }}>
            <View style={{ flexDirection: "row", gap: 24 }}>
              <Skeleton style={{ width: 152, height: 224 }} />
              <View style={{ flex: 1, gap: 12 }}>
                <Skeleton style={{ width: 320, height: 34 }} />
                <Skeleton style={{ width: 420, height: 18 }} />
                <Skeleton style={{ width: "100%", height: 56 }} />
              </View>
            </View>
          </View>
        ) : (
          (() => {
            const item = detailItem()!;
            const posterTag = item.ImageTags?.Primary;
            const posterUrl =
              serverUrl && posterTag
                ? buildEmbyImageUrl(serverUrl, item.Id, "Primary", posterTag, 480)
                : null;

            const sources = item.MediaSources ?? [];
            const activeSource =
              sources.find((s) => s.Id === selectedSourceId()) ?? sources[0] ?? null;
            const streams = activeSource?.MediaStreams ?? [];
            const videoStream = streams.find((s) => s.Type === "Video");
            const audioStreams = streams.filter((s) => s.Type === "Audio");
            const subStreams = streams.filter((s) => s.Type === "Subtitle");

            const sourceOptions = sources.map((s) => ({
              value: s.Id,
              title: s.Name ?? s.Container?.toUpperCase() ?? "默认版本",
            }));
            const audioOptions = audioStreams.map((a) => ({
              value: String(a.Index),
              title: a.DisplayTitle ?? a.Title ?? a.Language ?? `音轨 ${a.Index}`,
            }));
            const subOptions = [
              { value: "off", title: "关闭字幕" },
              ...subStreams.map((s) => ({
                value: String(s.Index),
                title: s.DisplayTitle ?? s.Title ?? s.Language ?? `字幕 ${s.Index}`,
              })),
            ];

            const actors = (item.People ?? []).filter((p) => p.Type === "Actor").slice(0, 8);
            const directors = (item.People ?? [])
              .filter((p) => p.Type === "Director")
              .map((p) => p.Name)
              .join(" / ");
            const writers = (item.People ?? [])
              .filter((p) => p.Type === "Writer")
              .map((p) => p.Name)
              .slice(0, 2)
              .join(" / ");
            const studio = item.Studios?.[0]?.Name ?? "—";
            const createdDate = item.DateCreated ? item.DateCreated.slice(0, 10) : "—";

            const resumeTicks = item.UserData?.PlaybackPositionTicks ?? 0;
            const isFav = Boolean(item.UserData?.IsFavorite);
            const isPlayed = Boolean(item.UserData?.Played);

            const metaItems: string[] = [];
            if (item.CommunityRating) metaItems.push(`TMDB ${item.CommunityRating.toFixed(1)}`);
            if (item.PremiereDate) metaItems.push(item.PremiereDate.slice(0, 10));
            else if (item.ProductionYear) metaItems.push(String(item.ProductionYear));
            const runtime = formatRuntimeTicks(item.RunTimeTicks);
            if (runtime) metaItems.push(runtime);
            if (item.Genres?.length) metaItems.push(item.Genres.slice(0, 3).join(" / "));
            if (item.OfficialRating) metaItems.push(item.OfficialRating);

            const buildPlaySelection = (fromStart: boolean) => ({
              sourceId: activeSource?.Id,
              audioIndex: selectedAudioIdx() ? Number(selectedAudioIdx()) : undefined,
              subtitleIndex:
                selectedSubIdx() && selectedSubIdx() !== "off"
                  ? Number(selectedSubIdx())
                  : undefined,
              fromStart,
            });

            return (
              <View style={{ gap: 28 }}>
                <View class="px-12 pb-8 border-b border-border">
                  <View style={{ flexDirection: "row", gap: 28, alignItems: "flex-end" }}>
                    <View
                      class="rounded-md bg-card border border-border overflow-hidden"
                      style={{ width: 152, height: 224 }}
                    >
                      {posterUrl ? (
                        <Image
                          src={posterUrl}
                          class="object-cover"
                          style={{ width: 152, height: 224 }}
                        />
                      ) : (
                        <View style={{ flex: 1, padding: 12, justifyContent: "flex-end" }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            {item.Name}
                          </Text>
                        </View>
                      )}
                    </View>

                    <View style={{ flex: 1, gap: 10 }}>
                      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                        <Text class="text-foreground font-semibold" style={{ fontSize: 32 }}>
                          {item.Name}
                        </Text>
                        {item.OriginalTitle && item.OriginalTitle !== item.Name ? (
                          <Text class="text-muted-foreground" style={{ fontSize: 17 }}>
                            {item.OriginalTitle}
                          </Text>
                        ) : null}
                      </View>

                      {metaItems.length > 0 ? (
                        <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                          {metaItems.join("  ·  ")}
                        </Text>
                      ) : null}

                      {item.Overview ? (
                        <Text
                          class="text-muted-foreground"
                          style={{ fontSize: 13, lineHeight: 21, maxWidth: 760 }}
                        >
                          {item.Overview}
                        </Text>
                      ) : null}

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4 }}>
                        <Button
                          label={
                            resumeTicks > 0
                              ? `继续播放 · ${formatPositionTicks(resumeTicks)}`
                              : "立即播放"
                          }
                          variant="default"
                          onPress={() => props.onPlayItem(item, buildPlaySelection(false))}
                        />
                        {resumeTicks > 0 ? (
                          <Button
                            label="从头播放"
                            variant="ghost"
                            onPress={() => props.onPlayItem(item, buildPlaySelection(true))}
                          />
                        ) : null}
                        <Button
                          label={isFav ? "已收藏" : "收藏"}
                          icon="heart"
                          variant={isFav ? "secondary" : "ghost"}
                          size="sm"
                          onPress={() => void toggleDetailFavorite()}
                        />
                        <Button
                          label={isPlayed ? "已看" : "标为已看"}
                          icon="check"
                          variant={isPlayed ? "secondary" : "ghost"}
                          size="sm"
                          onPress={() => void toggleDetailPlayed()}
                        />
                      </View>
                    </View>
                  </View>
                </View>

                <View class="px-12" style={{ flexDirection: "row", gap: 44 }}>
                  <View style={{ flex: 1, gap: 24 }}>
                    {sources.length > 0 ? (
                      <View style={{ flexDirection: "row", gap: 14 }}>
                        <View style={{ flex: 1, gap: 6 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            版本 / 视频轨
                          </Text>
                          <Select
                            items={sourceOptions}
                            value={activeSource?.Id ?? null}
                            size="sm"
                            placeholder="选择版本"
                            onValueChange={(e) => selectedSourceId.set(e.value)}
                          />
                        </View>

                        <View style={{ flex: 1, gap: 6 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            音频轨
                          </Text>
                          <Select
                            items={audioOptions}
                            value={selectedAudioIdx() ?? (audioOptions[0]?.value ?? null)}
                            size="sm"
                            placeholder="默认音轨"
                            onValueChange={(e) => selectedAudioIdx.set(e.value)}
                          />
                        </View>

                        <View style={{ flex: 1, gap: 6 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            字幕轨
                          </Text>
                          <Select
                            items={subOptions}
                            value={selectedSubIdx() ?? (subOptions[1]?.value ?? "off")}
                            size="sm"
                            placeholder="默认字幕"
                            onValueChange={(e) => selectedSubIdx.set(e.value)}
                          />
                        </View>
                      </View>
                    ) : null}

                    <Tabs defaultValue={detailEpisodes().length > 0 ? "episodes" : "cast"}>
                      <TabsList variant="line">
                        {detailEpisodes().length > 0 ? (
                          <TabsTrigger
                            value="episodes"
                            label={`分集列表 (${detailEpisodes().length})`}
                          />
                        ) : null}
                        <TabsTrigger value="cast" label="演职员与制作" />
                        {item.Chapters && item.Chapters.length > 0 ? (
                          <TabsTrigger
                            value="chapters"
                            label={`章节标记 (${item.Chapters.length})`}
                          />
                        ) : null}
                      </TabsList>

                      {detailEpisodes().length > 0 ? (
                        <TabsContent value="episodes">
                          {(() => {
                            const allEps = detailEpisodes();
                            const seasonNumbers = Array.from(
                              new Set(allEps.map((ep) => ep.ParentIndexNumber ?? 1)),
                            ).sort((a, b) => {
                              if (a === 0) return 1;
                              if (b === 0) return -1;
                              return a - b;
                            });
                            const activeSeason =
                              selectedSeason() !== null && seasonNumbers.includes(selectedSeason()!)
                                ? selectedSeason()!
                                : (seasonNumbers[0] ?? 1);
                            const seasonEps = allEps.filter(
                              (ep) => (ep.ParentIndexNumber ?? 1) === activeSeason,
                            );

                            return (
                              <View style={{ paddingTop: 16, gap: 16 }}>
                                {seasonNumbers.length > 1 ? (
                                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                                    {seasonNumbers.map((num) => (
                                      <Button
                                        label={num === 0 ? "特别篇" : `第 ${num} 季`}
                                        size="sm"
                                        variant={activeSeason === num ? "secondary" : "ghost"}
                                        onPress={() => selectedSeason.set(num)}
                                      />
                                    ))}
                                  </View>
                                ) : null}

                                <View style={{ gap: 14 }}>
                                  {seasonEps.map((ep) => {
                                    const epThumbTag = ep.ImageTags?.Primary;
                                    const epThumbUrl =
                                      serverUrl && epThumbTag
                                        ? buildEmbyImageUrl(
                                            serverUrl,
                                            ep.Id,
                                            "Primary",
                                            epThumbTag,
                                            480,
                                          )
                                        : null;
                                    const epProgress = Math.min(
                                      100,
                                      Math.max(0, Math.round(ep.UserData?.PlayedPercentage ?? 0)),
                                    );
                                    const epPlayed = Boolean(ep.UserData?.Played);
                                    const epLabel = ep.IndexNumber
                                      ? `E${String(ep.IndexNumber).padStart(2, "0")}`
                                      : "";

                                    return (
                                      <View
                                        onPress={() => props.onPlayItem(ep)}
                                        class="pb-4 border-b border-border"
                                        style={{
                                          flexDirection: "row",
                                          alignItems: "center",
                                          gap: 16,
                                        }}
                                      >
                                        <View
                                          class="rounded-md bg-card overflow-hidden"
                                          style={{ width: 212, height: 120, position: "relative" }}
                                        >
                                          {epThumbUrl ? (
                                            <Image
                                              src={epThumbUrl}
                                              class="object-cover"
                                              style={{ width: 212, height: 120 }}
                                            />
                                          ) : (
                                            <View
                                              style={{
                                                flex: 1,
                                                alignItems: "center",
                                                justifyContent: "center",
                                              }}
                                            >
                                              <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                                                {epLabel || ep.Name}
                                              </Text>
                                            </View>
                                          )}

                                          {epProgress > 0 && epProgress < 95 ? (
                                            <View
                                              style={{
                                                position: "absolute",
                                                left: 8,
                                                right: 8,
                                                bottom: 8,
                                                height: 3,
                                                backgroundColor: "rgba(255,255,255,0.25)",
                                                borderRadius: 99,
                                              }}
                                            >
                                              <View
                                                style={{
                                                  width: `${epProgress}%`,
                                                  height: 3,
                                                  backgroundColor: "#f4f4f5",
                                                  borderRadius: 99,
                                                }}
                                              />
                                            </View>
                                          ) : null}
                                        </View>

                                        <View style={{ flex: 1, gap: 6 }}>
                                          <View
                                            style={{
                                              flexDirection: "row",
                                              alignItems: "center",
                                              justifyContent: "space-between",
                                              gap: 12,
                                            }}
                                          >
                                            <Text
                                              class="text-foreground font-medium line-clamp-1"
                                              style={{ fontSize: 14, flex: 1 }}
                                            >
                                              {epLabel ? `${epLabel} · ` : ""}
                                              {ep.Name}
                                            </Text>
                                            <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                                              {[
                                                epPlayed ? "已看" : "",
                                                formatRuntimeTicks(ep.RunTimeTicks),
                                              ]
                                                .filter(Boolean)
                                                .join(" · ")}
                                            </Text>
                                          </View>

                                          {ep.Overview ? (
                                            <Text
                                              class="text-muted-foreground line-clamp-2"
                                              style={{ fontSize: 12, lineHeight: 19 }}
                                            >
                                              {ep.Overview}
                                            </Text>
                                          ) : null}
                                        </View>
                                      </View>
                                    );
                                  })}
                                </View>
                              </View>
                            );
                          })()}
                        </TabsContent>
                      ) : null}

                      <TabsContent value="cast">
                        <View style={{ paddingTop: 16, gap: 20 }}>
                          {actors.length > 0 ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 20 }}>
                              {actors.map((person) => (
                                <View style={{ width: 170, gap: 2 }}>
                                  <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                                    {person.Name}
                                  </Text>
                                  {person.Role ? (
                                    <Text
                                      class="text-muted-foreground line-clamp-1"
                                      style={{ fontSize: 11 }}
                                    >
                                      {person.Role}
                                    </Text>
                                  ) : null}
                                </View>
                              ))}
                            </View>
                          ) : (
                            <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                              暂无演职员信息
                            </Text>
                          )}

                          <Separator />

                          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 28 }}>
                            <View style={{ minWidth: 140, gap: 3 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                导演
                              </Text>
                              <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                                {directors || "—"}
                              </Text>
                            </View>
                            <View style={{ minWidth: 140, gap: 3 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                编剧
                              </Text>
                              <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                                {writers || "—"}
                              </Text>
                            </View>
                            <View style={{ minWidth: 140, gap: 3 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                出品方
                              </Text>
                              <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                                {studio}
                              </Text>
                            </View>
                            <View style={{ minWidth: 120, gap: 3 }}>
                              <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                入库时间
                              </Text>
                              <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                                {createdDate}
                              </Text>
                            </View>
                          </View>
                        </View>
                      </TabsContent>

                      {item.Chapters && item.Chapters.length > 0 ? (
                        <TabsContent value="chapters">
                          <View style={{ paddingTop: 14 }}>
                            {item.Chapters.map((ch, idx) => (
                              <View
                                class="py-2 border-b border-border"
                                style={{
                                  flexDirection: "row",
                                  justifyContent: "space-between",
                                }}
                              >
                                <Text class="text-foreground" style={{ fontSize: 13 }}>
                                  {ch.Name || `章节 ${idx + 1}`}
                                </Text>
                                <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                                  {formatPositionTicks(ch.StartPositionTicks)}
                                </Text>
                              </View>
                            ))}
                          </View>
                        </TabsContent>
                      ) : null}
                    </Tabs>
                  </View>

                  <View
                    class="border-l border-border pl-6"
                    style={{ width: 280, gap: 20 }}
                  >
                    <View style={{ gap: 10 }}>
                      <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                        媒体规格
                      </Text>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          文件
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 12 }}>
                          {[
                            activeSource?.Container?.toUpperCase(),
                            formatFileSizeBytes(activeSource?.Size),
                          ]
                            .filter(Boolean)
                            .join(" · ") || "—"}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          视频
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 12 }}>
                          {videoStream?.DisplayTitle ?? videoStream?.Codec?.toUpperCase() ?? "—"}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          动态范围
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 12 }}>
                          {videoStream?.VideoRange ?? "SDR"}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          平均码率
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 12 }}>
                          {formatBitrateMbps(activeSource?.Bitrate) || "—"}
                        </Text>
                      </View>
                    </View>

                    <Separator />

                    <View style={{ gap: 10 }}>
                      <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                        追踪平台同步
                      </Text>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          Bangumi
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {item.ProviderIds?.Bangumi ? `#${item.ProviderIds.Bangumi}` : "待绑定"}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          AniList / MAL
                        </Text>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          {item.ProviderIds?.AniList || item.ProviderIds?.MyAnimeList
                            ? "已关联"
                            : "待绑定"}
                        </Text>
                      </View>
                    </View>
                  </View>
                </View>
              </View>
            );
          })()
        )}
      </View>
    </Scroll>
  );
}
