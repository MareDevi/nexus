import { Image, Scroll, Text, View, signal } from "nsh";
import { Button, Select, Separator, Skeleton } from "nsh-shadcn";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { PosterTile } from "../../components/media/PosterTile";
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
  detailSimilar,
  showDetailSkeleton,
  toggleDetailFavorite,
  toggleDetailPlayed,
} from "../media/store";

export interface DetailScreenProps {
  onOpenDetail: (itemId: string) => void;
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
      <View class="bg-background" style={{ width: "100%", paddingBottom: 64 }}>
        {showDetailSkeleton() || !detailItem() ? (
          <View class="px-8 pt-24 pb-8" style={{ gap: 24 }}>
            <View style={{ flexDirection: "row", gap: 28 }}>
              <Skeleton style={{ width: 176, height: 264 }} />
              <View style={{ flex: 1, gap: 12 }}>
                <Skeleton style={{ width: 340, height: 36 }} />
                <Skeleton style={{ width: 420, height: 18 }} />
                <Skeleton style={{ width: "100%", height: 64 }} />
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
            const backdropTag = item.BackdropImageTags?.[0];
            const backdropUrl =
              serverUrl && backdropTag
                ? buildEmbyImageUrl(serverUrl, item.Id, "Backdrop", backdropTag, 1920)
                : null;

            const sources = item.MediaSources ?? [];
            const activeSource =
              sources.find((s) => s.Id === selectedSourceId()) ?? sources[0] ?? null;
            const streams = activeSource?.MediaStreams ?? [];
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

            const actors = (item.People ?? []).filter((p) => p.Type === "Actor").slice(0, 18);
            const directors = (item.People ?? [])
              .filter((p) => p.Type === "Director")
              .map((p) => p.Name)
              .slice(0, 4)
              .join(" / ");
            const studios = (item.Studios ?? []).map((s) => s.Name).slice(0, 4);
            const externalLinks = item.ExternalUrls ?? [];

            const resumeTicks = item.UserData?.PlaybackPositionTicks ?? 0;
            const isFav = Boolean(item.UserData?.IsFavorite);
            const isPlayed = Boolean(item.UserData?.Played);

            const metaItems: string[] = [];
            if (item.CommunityRating) metaItems.push(`★ ${item.CommunityRating.toFixed(1)}`);
            if (item.PremiereDate) metaItems.push(item.PremiereDate.slice(0, 10));
            else if (item.ProductionYear) metaItems.push(String(item.ProductionYear));
            const runtime = formatRuntimeTicks(item.RunTimeTicks);
            if (runtime) metaItems.push(runtime);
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
            const seasonEps = allEps.filter((ep) => (ep.ParentIndexNumber ?? 1) === activeSeason);

            return (
              <View style={{ width: "100%", gap: 36 }}>
                {/* Full-bleed Backdrop Hero under overlaid FloatingNav */}
                <View
                  class="bg-card"
                  style={{
                    width: "100%",
                    minHeight: 450,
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
                        opacity: 0.45,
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
                      backgroundColor: "rgba(9, 9, 11, 0.56)",
                    }}
                  />

                  <View class="px-8 pt-24 pb-10" style={{ width: "100%", gap: 24 }}>
                    <View style={{ flexDirection: "row", gap: 28, alignItems: "flex-end" }}>
                      <View
                        class="rounded-md bg-card overflow-hidden"
                        style={{ width: 176, height: 264 }}
                      >
                        {posterUrl ? (
                          <Image
                            src={posterUrl}
                            class="object-cover"
                            style={{ width: 176, height: 264 }}
                          />
                        ) : (
                          <View style={{ flex: 1, padding: 14, justifyContent: "flex-end" }}>
                            <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                              {item.Name}
                            </Text>
                          </View>
                        )}
                      </View>

                      <View style={{ flex: 1, gap: 10 }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "baseline",
                            gap: 12,
                            flexWrap: "wrap",
                          }}
                        >
                          <Text class="text-foreground font-semibold" style={{ fontSize: 36 }}>
                            {item.Name}
                          </Text>
                          {item.OriginalTitle && item.OriginalTitle !== item.Name ? (
                            <Text class="text-foreground/65" style={{ fontSize: 17 }}>
                              {item.OriginalTitle}
                            </Text>
                          ) : null}
                        </View>

                        {metaItems.length > 0 ? (
                          <Text class="text-foreground/80" style={{ fontSize: 13 }}>
                            {metaItems.join("  ·  ")}
                          </Text>
                        ) : null}

                        {item.Overview ? (
                          <Text
                            class="text-foreground/75 line-clamp-3"
                            style={{ fontSize: 13.5, lineHeight: 22, maxWidth: 820 }}
                          >
                            {item.Overview}
                          </Text>
                        ) : null}

                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 10,
                            marginTop: 6,
                          }}
                        >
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
                              variant="secondary"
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

                    {sources.length > 0 ? (
                      <View style={{ flexDirection: "row", gap: 16, maxWidth: 960 }}>
                        <View style={{ flex: 1, gap: 5 }}>
                          <Text class="text-foreground/65" style={{ fontSize: 11 }}>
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
                        <View style={{ flex: 1, gap: 5 }}>
                          <Text class="text-foreground/65" style={{ fontSize: 11 }}>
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
                        <View style={{ flex: 1, gap: 5 }}>
                          <Text class="text-foreground/65" style={{ fontSize: 11 }}>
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
                  </View>
                </View>

                {/* Episodes section (for Series, with multi-season switcher & 16:9 thumbnails) */}
                {allEps.length > 0 ? (
                  <View class="px-8" style={{ width: "100%", gap: 16 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 16,
                      }}
                    >
                      <Text class="text-foreground font-semibold" style={{ fontSize: 17 }}>
                        分集列表
                      </Text>
                      {seasonNumbers.length > 1 ? (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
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
                    </View>

                    <View style={{ gap: 14 }}>
                      {seasonEps.map((ep) => {
                        const epThumbTag = ep.ImageTags?.Primary;
                        const epThumbUrl =
                          serverUrl && epThumbTag
                            ? buildEmbyImageUrl(serverUrl, ep.Id, "Primary", epThumbTag, 480)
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
                            style={{ flexDirection: "row", alignItems: "center", gap: 18 }}
                          >
                            <View
                              class="rounded-md bg-card overflow-hidden"
                              style={{ width: 224, height: 126, position: "relative" }}
                            >
                              {epThumbUrl ? (
                                <Image
                                  src={epThumbUrl}
                                  class="object-cover"
                                  style={{ width: 224, height: 126 }}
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
                                  {[epPlayed ? "已看" : "", formatRuntimeTicks(ep.RunTimeTicks)]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </Text>
                              </View>
                              {ep.Overview ? (
                                <Text
                                  class="text-muted-foreground line-clamp-2"
                                  style={{ fontSize: 12.5, lineHeight: 20 }}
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
                ) : null}

                {/* Actors & Voice Cast with real Emby portraits (Tsukimi-inspired) */}
                {actors.length > 0 ? (
                  <HorizontalShelf title="演职员" stepPx={560}>
                    {actors.map((person) => {
                      const portraitUrl =
                        serverUrl && person.Id && person.PrimaryImageTag
                          ? buildEmbyImageUrl(
                              serverUrl,
                              person.Id,
                              "Primary",
                              person.PrimaryImageTag,
                              320,
                            )
                          : null;
                      return (
                        <View style={{ width: 136, gap: 8 }}>
                          <View
                            class="rounded-md bg-card overflow-hidden"
                            style={{ width: 136, height: 192 }}
                          >
                            {portraitUrl ? (
                              <Image
                                src={portraitUrl}
                                class="object-cover"
                                style={{ width: 136, height: 192 }}
                              />
                            ) : (
                              <View
                                style={{
                                  flex: 1,
                                  alignItems: "center",
                                  justifyContent: "center",
                                  padding: 10,
                                }}
                              >
                                <Text class="text-muted-foreground font-semibold" style={{ fontSize: 20 }}>
                                  {person.Name.slice(0, 1)}
                                </Text>
                              </View>
                            )}
                          </View>
                          <View style={{ gap: 2 }}>
                            <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: 13 }}>
                              {person.Name}
                            </Text>
                            {person.Role ? (
                              <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: 11 }}>
                                {person.Role}
                              </Text>
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
                  </HorizontalShelf>
                ) : null}

                {/* Similar / Recommended shelf (Tsukimi-inspired) */}
                {detailSimilar().length > 0 ? (
                  <HorizontalShelf title="相似推荐" stepPx={640}>
                    {detailSimilar().map((sim) => (
                      <PosterTile
                        item={sim}
                        serverUrl={serverUrl}
                        onOpen={props.onOpenDetail}
                      />
                    ))}
                  </HorizontalShelf>
                ) : null}

                {/* Metadata, Genres, Studios, External Links & Tracker Sync */}
                <View class="px-8" style={{ width: "100%", gap: 18 }}>
                  <Separator />
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 36 }}>
                    {directors ? (
                      <View style={{ maxWidth: 320, gap: 4 }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          导演
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 13 }}>
                          {directors}
                        </Text>
                      </View>
                    ) : null}

                    {studios.length > 0 ? (
                      <View style={{ maxWidth: 320, gap: 4 }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          制作方
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 13 }}>
                          {studios.join(" · ")}
                        </Text>
                      </View>
                    ) : null}

                    {item.Genres && item.Genres.length > 0 ? (
                      <View style={{ maxWidth: 360, gap: 4 }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          类型
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 13 }}>
                          {item.Genres.join(" · ")}
                        </Text>
                      </View>
                    ) : null}

                    {externalLinks.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                          外部数据库
                        </Text>
                        <Text class="text-foreground" style={{ fontSize: 13 }}>
                          {externalLinks.map((l) => l.Name).join(" · ")}
                        </Text>
                      </View>
                    ) : null}

                    <View style={{ gap: 4 }}>
                      <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                        追踪同步
                      </Text>
                      <Text class="text-muted-foreground" style={{ fontSize: 13 }}>
                        Bangumi / AniList / MAL（阶段 4 接入）
                      </Text>
                    </View>
                  </View>
                </View>

                {/* Tsukimi-inspired Full MediaInfo Streams strip */}
                {sources.length > 0 ? (
                  <View class="px-8" style={{ width: "100%", gap: 16 }}>
                    <Separator />
                    <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
                      媒体流信息
                    </Text>

                    {sources.map((src) => {
                      const srcStreams = src.MediaStreams ?? [];
                      return (
                        <View style={{ width: "100%", gap: 10 }}>
                          <View style={{ gap: 2 }}>
                            <Text class="text-foreground font-medium" style={{ fontSize: 13 }}>
                              {src.Name ?? "媒体源"}
                            </Text>
                            <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                              {[
                                src.Container?.toUpperCase(),
                                formatFileSizeBytes(src.Size),
                                formatBitrateMbps(src.Bitrate),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </Text>
                          </View>

                          <Scroll horizontal scrollbar={false} fadingEdgeLength={{ end: 32 }}>
                            <View style={{ flexDirection: "row", gap: 12 }}>
                              {srcStreams.map((st) => (
                                <View
                                  class="p-3 rounded-md bg-card border border-border"
                                  style={{ width: 220, gap: 4 }}
                                >
                                  <Text class="text-foreground font-semibold" style={{ fontSize: 12 }}>
                                    {st.Type === "Video"
                                      ? "视频"
                                      : st.Type === "Audio"
                                        ? "音频"
                                        : st.Type === "Subtitle"
                                          ? "字幕"
                                          : st.Type}
                                  </Text>
                                  {st.Codec ? (
                                    <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                      编码：{st.Codec.toUpperCase()}
                                    </Text>
                                  ) : null}
                                  {st.Width && st.Height ? (
                                    <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                      分辨率：{st.Width}×{st.Height}
                                    </Text>
                                  ) : null}
                                  {st.VideoRange ? (
                                    <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                      动态范围：{st.VideoRange}
                                    </Text>
                                  ) : null}
                                  {st.Language ? (
                                    <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                      语言：{st.Language}
                                    </Text>
                                  ) : null}
                                  {st.ChannelLayout || st.Channels ? (
                                    <Text class="text-muted-foreground" style={{ fontSize: 11.5 }}>
                                      声道：{st.ChannelLayout ?? `${st.Channels} ch`}
                                    </Text>
                                  ) : null}
                                  {st.DisplayTitle ? (
                                    <Text
                                      class="text-muted-foreground line-clamp-2"
                                      style={{ fontSize: 11 }}
                                    >
                                      {st.DisplayTitle}
                                    </Text>
                                  ) : null}
                                </View>
                              ))}
                            </View>
                          </Scroll>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          })()
        )}
      </View>
    </Scroll>
  );
}
