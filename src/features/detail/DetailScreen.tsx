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
    selection?: {
      sourceId?: string;
      audioIndex?: number;
      subtitleIndex?: number | "off";
      fromStart?: boolean;
    },
  ) => void;
}

export function DetailScreen(props: DetailScreenProps) {
  const selectedSourceId = signal<string | null>(null);
  const selectedAudioIdx = signal<string | null>(null);
  const selectedSubIdx = signal<string | null>(null);
  const selectedSeason = signal<number | null>(null);
  const selectedEpisodeId = signal<string | null>(null);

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

            const activeEpisode =
              allEps.length > 0
                ? (allEps.find((e) => e.Id === selectedEpisodeId()) ??
                  seasonEps.find((e) => !e.UserData?.Played) ??
                  seasonEps[0] ??
                  allEps[0])
                : null;
            const playableTarget = activeEpisode ?? item;

            const sources = playableTarget.MediaSources ?? [];
            const activeSource =
              sources.find((s) => s.Id === selectedSourceId()) ?? sources[0] ?? null;
            const streams = activeSource?.MediaStreams ?? [];
            const videoStream = streams.find((s) => s.Type === "Video");
            const audioStreams = streams.filter((s) => s.Type === "Audio");
            const subStreams = streams.filter((s) => s.Type === "Subtitle");
            const primaryAudio = audioStreams.find((a) => a.IsDefault) ?? audioStreams[0];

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

            const resumeTicks = playableTarget.UserData?.PlaybackPositionTicks ?? 0;
            const isFav = Boolean(item.UserData?.IsFavorite);
            const isPlayed = Boolean(item.UserData?.Played);

            const activeEpTag = activeEpisode?.IndexNumber
              ? `E${String(activeEpisode.IndexNumber).padStart(2, "0")}`
              : "";

            const metaItems: string[] = [];
            if (item.CommunityRating) metaItems.push(`★ ${item.CommunityRating.toFixed(1)}`);
            if (item.PremiereDate) metaItems.push(item.PremiereDate.slice(0, 10));
            else if (item.ProductionYear) metaItems.push(String(item.ProductionYear));
            const runtime = formatRuntimeTicks(playableTarget.RunTimeTicks ?? item.RunTimeTicks);
            if (runtime) metaItems.push(runtime);
            if (item.OfficialRating) metaItems.push(item.OfficialRating);

            const buildPlaySelection = (fromStart: boolean) => ({
              sourceId: activeSource?.Id,
              audioIndex: selectedAudioIdx() ? Number(selectedAudioIdx()) : undefined,
              subtitleIndex:
                selectedSubIdx() === "off"
                  ? ("off" as const)
                  : selectedSubIdx()
                    ? Number(selectedSubIdx())
                    : undefined,
              fromStart,
            });

            return (
              <View style={{ width: "100%", gap: 36 }}>
                {/* Full-bleed Backdrop Hero under overlaid FloatingNav */}
                <View
                  class="bg-background"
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
                        opacity: 0.56,
                        maskImage:
                          "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.88) 45%, rgba(0,0,0,0.35) 78%, rgba(0,0,0,0) 100%)",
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
                        "linear-gradient(to right, rgba(0,0,0,0.58) 0%, rgba(0,0,0,0.22) 60%, rgba(0,0,0,0) 100%)",
                      maskImage:
                        "linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.8) 65%, rgba(0,0,0,0) 100%)",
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
                                ? `继续播放${activeEpTag ? ` ${activeEpTag}` : ""} · ${formatPositionTicks(resumeTicks)}`
                                : activeEpTag
                                  ? `播放 ${activeEpTag}`
                                  : "立即播放"
                            }
                            variant="default"
                            onPress={() => props.onPlayItem(playableTarget, buildPlaySelection(false))}
                          />
                          {resumeTicks > 0 ? (
                            <Button
                              label="从头播放"
                              variant="secondary"
                              onPress={() => props.onPlayItem(playableTarget, buildPlaySelection(true))}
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
                      <View style={{ gap: 8, maxWidth: 960 }}>
                        {activeEpisode ? (
                          <Text class="text-foreground/75" style={{ fontSize: 12 }}>
                            当前剧集：{activeEpTag ? `${activeEpTag} · ` : ""}
                            {activeEpisode.Name}
                          </Text>
                        ) : null}
                        <View style={{ flexDirection: "row", gap: 16 }}>
                          <View style={{ flex: 1, gap: 5 }}>
                            <Text class="text-foreground/65" style={{ fontSize: 11 }}>
                              版本 / 视频轨
                            </Text>
                            <Select
                              items={sourceOptions}
                              value={activeSource?.Id ?? null}
                              size="sm"
                              placeholder="选择版本"
                              onValueChange={(e) => {
                                selectedSourceId.set(e.value);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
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
                      </View>
                    ) : null}
                  </View>
                </View>

                {/* Two-column body: main media shelves on left, clean borderless specs/credits/trackers on right */}
                <View class="px-8" style={{ width: "100%", flexDirection: "row", gap: 40, alignItems: "flex-start" }}>
                  <View style={{ flex: 1, minWidth: 0, gap: 36 }}>
                    {/* Episodes shelf (Tsukimi-style horizontal 16:9 cards + season selector) */}
                    {allEps.length > 0 ? (
                      <HorizontalShelf
                        title={`分集 (${seasonEps.length})`}
                        stepPx={580}
                        action={
                          seasonNumbers.length > 1 ? (
                            <View style={{ flexDirection: "row", gap: 4, marginRight: 6 }}>
                              {seasonNumbers.map((num) => (
                                <Button
                                  label={num === 0 ? "特别篇" : `第 ${num} 季`}
                                  size="sm"
                                  variant={activeSeason === num ? "secondary" : "ghost"}
                                  onPress={() => selectedSeason.set(num)}
                                />
                              ))}
                            </View>
                          ) : undefined
                        }
                      >
                        {seasonEps.map((ep) => {
                          const epThumbTag = ep.ImageTags?.Primary;
                          const epThumbUrl =
                            serverUrl && epThumbTag
                              ? buildEmbyImageUrl(serverUrl, ep.Id, "Primary", epThumbTag, 520)
                              : null;
                          const epProgress = Math.min(
                            100,
                            Math.max(0, Math.round(ep.UserData?.PlayedPercentage ?? 0)),
                          );
                          const epPlayed = Boolean(ep.UserData?.Played);
                          const epLabel = ep.IndexNumber
                            ? `E${String(ep.IndexNumber).padStart(2, "0")}`
                            : "";
                          const isSelected = activeEpisode?.Id === ep.Id;

                          return (
                            <View
                              onPress={() => {
                                selectedEpisodeId.set(ep.Id);
                                selectedSourceId.set(null);
                                selectedAudioIdx.set(null);
                                selectedSubIdx.set(null);
                              }}
                              style={{ width: 268, gap: 8 }}
                            >
                              <View
                                class={
                                  isSelected
                                    ? "rounded-md bg-card overflow-hidden border-2 border-primary"
                                    : "rounded-md bg-card overflow-hidden"
                                }
                                style={{ width: 268, height: 150, position: "relative" }}
                              >
                                {epThumbUrl ? (
                                  <Image
                                    src={epThumbUrl}
                                    class="object-cover"
                                    style={{ width: 268, height: 150 }}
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
                                      left: 10,
                                      right: 10,
                                      bottom: 10,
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

                              <View style={{ gap: 3 }}>
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 8,
                                  }}
                                >
                                  <Text
                                    class="text-foreground font-medium line-clamp-1"
                                    style={{ fontSize: 13, flex: 1 }}
                                  >
                                    {epLabel ? `${epLabel} · ` : ""}
                                    {ep.Name}
                                  </Text>
                                  <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                                    {[epPlayed ? "已看" : "", formatRuntimeTicks(ep.RunTimeTicks)]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </Text>
                                </View>
                                {ep.Overview ? (
                                  <Text
                                    class="text-muted-foreground line-clamp-2"
                                    style={{ fontSize: 11.5, lineHeight: 17 }}
                                  >
                                    {ep.Overview}
                                  </Text>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}
                      </HorizontalShelf>
                    ) : null}

                    {/* Actors & Voice Cast with real Emby portraits */}
                    {actors.length > 0 ? (
                      <HorizontalShelf title="演职员" stepPx={520}>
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
                            <View style={{ width: 132, gap: 8 }}>
                              <View
                                class="rounded-md bg-card overflow-hidden"
                                style={{ width: 132, height: 186 }}
                              >
                                {portraitUrl ? (
                                  <Image
                                    src={portraitUrl}
                                    class="object-cover"
                                    style={{ width: 132, height: 186 }}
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
                                    <Text
                                      class="text-muted-foreground font-semibold"
                                      style={{ fontSize: 20 }}
                                    >
                                      {person.Name.slice(0, 1)}
                                    </Text>
                                  </View>
                                )}
                              </View>
                              <View style={{ gap: 2 }}>
                                <Text
                                  class="text-foreground font-medium line-clamp-1"
                                  style={{ fontSize: 13 }}
                                >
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
                            </View>
                          );
                        })}
                      </HorizontalShelf>
                    ) : null}

                    {/* Similar / Recommended shelf */}
                    {detailSimilar().length > 0 ? (
                      <HorizontalShelf title="相似推荐" stepPx={600}>
                        {detailSimilar().map((sim) => (
                          <PosterTile
                            item={sim}
                            serverUrl={serverUrl}
                            onOpen={props.onOpenDetail}
                          />
                        ))}
                      </HorizontalShelf>
                    ) : null}
                  </View>

                  {/* Clean borderless right info column */}
                  <View
                    class="border-l border-border pl-7"
                    style={{ width: 300, gap: 22 }}
                  >
                    {activeSource ? (
                      <View style={{ gap: 10 }}>
                        <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                          媒体规格
                        </Text>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            文件
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {[
                              activeSource.Container?.toUpperCase(),
                              formatFileSizeBytes(activeSource.Size),
                            ]
                              .filter(Boolean)
                              .join(" · ") || "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            视频
                          </Text>
                          <Text class="text-foreground line-clamp-1" style={{ fontSize: 12 }}>
                            {videoStream?.DisplayTitle ??
                              [
                                videoStream?.Codec?.toUpperCase(),
                                videoStream?.Width && videoStream?.Height
                                  ? `${videoStream.Width}×${videoStream.Height}`
                                  : "",
                              ]
                                .filter(Boolean)
                                .join(" · ") ??
                              "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            动态范围
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {videoStream?.VideoRange ?? "SDR"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            码率
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {formatBitrateMbps(activeSource.Bitrate) || "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            音频
                          </Text>
                          <Text class="text-foreground line-clamp-1" style={{ fontSize: 12 }}>
                            {primaryAudio?.DisplayTitle ??
                              [
                                primaryAudio?.Codec?.toUpperCase(),
                                primaryAudio?.ChannelLayout ??
                                  (primaryAudio?.Channels ? `${primaryAudio.Channels}ch` : ""),
                              ]
                                .filter(Boolean)
                                .join(" · ") ??
                              "—"}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 12 }}>
                            字幕轨
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12 }}>
                            {subStreams.length > 0 ? `${subStreams.length} 条` : "无"}
                          </Text>
                        </View>
                      </View>
                    ) : null}

                    {activeSource ? <Separator /> : null}

                    <View style={{ gap: 10 }}>
                      <Text class="text-muted-foreground font-semibold" style={{ fontSize: 12 }}>
                        制作与信息
                      </Text>
                      {directors ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            导演
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {directors}
                          </Text>
                        </View>
                      ) : null}
                      {studios.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            制作方
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {studios.join(" · ")}
                          </Text>
                        </View>
                      ) : null}
                      {item.Genres && item.Genres.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            类型
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {item.Genres.join(" · ")}
                          </Text>
                        </View>
                      ) : null}
                      {externalLinks.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                            外部数据库
                          </Text>
                          <Text class="text-foreground" style={{ fontSize: 12.5 }}>
                            {externalLinks.map((l) => l.Name).join(" · ")}
                          </Text>
                        </View>
                      ) : null}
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
