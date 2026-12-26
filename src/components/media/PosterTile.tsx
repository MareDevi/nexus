import { mediaLayout, posterHeight } from "../../theme/media";
import { Image, Text, View } from "nsh";
import { buildEmbyImageUrl, type EmbyMediaItem } from "../../lib/emby/media";

export interface PosterTileProps {
  item: EmbyMediaItem;
  serverUrl: string;
  variant?: "portrait" | "landscape";
  width?: number;
  onOpen: (itemId: string) => void;
}

export function PosterTile(props: PosterTileProps) {
  const { poster, progress: bar } = mediaLayout;
  const isLandscape = props.variant === "landscape";
  const width = props.width ?? (isLandscape ? poster.landscape : poster.portrait);
  const height = posterHeight(width, isLandscape);

  const backdropTag = props.item.BackdropImageTags?.[0];
  const primaryTag = props.item.ImageTags?.Primary;
  const imageUrl = isLandscape
    ? backdropTag
      ? buildEmbyImageUrl(props.serverUrl, props.item.Id, "Backdrop", backdropTag, 640)
      : primaryTag
        ? buildEmbyImageUrl(props.serverUrl, props.item.Id, "Primary", primaryTag, 640)
        : null
    : primaryTag
      ? buildEmbyImageUrl(props.serverUrl, props.item.Id, "Primary", primaryTag, 480)
      : null;

  const progress = Math.min(100, Math.max(0, Math.round(props.item.UserData?.PlayedPercentage ?? 0)));
  const subtitleParts: string[] = [];
  if (props.item.Type === "Episode" && props.item.ParentIndexNumber && props.item.IndexNumber) {
    subtitleParts.push(
      `S${props.item.ParentIndexNumber} · E${String(props.item.IndexNumber).padStart(2, "0")}`,
    );
  } else if (props.item.ProductionYear) {
    subtitleParts.push(String(props.item.ProductionYear));
  }
  if (props.item.CommunityRating) {
    subtitleParts.push(`★ ${props.item.CommunityRating.toFixed(1)}`);
  }

  return (
    <View onPress={() => props.onOpen(props.item.Id)} style={{ width, gap: poster.gap }}>
      <View
        class="rounded-md bg-card overflow-hidden"
        style={{ width, height, position: "relative" }}
      >
        {imageUrl ? (
          <Image src={imageUrl} class="object-cover" style={{ width, height }} />
        ) : (
          <View style={{ flex: 1, padding: poster.fallbackInset, justifyContent: "flex-end" }}>
            <Text class="text-muted-foreground font-medium line-clamp-2" style={{ fontSize: poster.title }}>
              {props.item.Name}
            </Text>
          </View>
        )}

        {progress > 0 && progress < 95 ? (
          <View
            style={{
              position: "absolute",
              left: bar.inset,
              right: bar.inset,
              bottom: bar.inset,
              height: bar.height,
              backgroundColor: bar.track,
              borderRadius: bar.radius,
            }}
          >
            <View
              style={{
                width: `${progress}%`,
                height: bar.height,
                backgroundColor: bar.fill,
                borderRadius: bar.radius,
              }}
            />
          </View>
        ) : null}
      </View>

      <View style={{ gap: poster.captionGap }}>
        <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: poster.title }}>
          {props.item.SeriesName ? `${props.item.SeriesName}` : props.item.Name}
        </Text>
        <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: poster.caption }}>
          {props.item.SeriesName && props.item.Type === "Episode"
            ? [subtitleParts[0], props.item.Name].filter(Boolean).join(" · ")
            : subtitleParts.join(" · ")}
        </Text>
      </View>
    </View>
  );
}
