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
  const isLandscape = props.variant === "landscape";
  const width = props.width ?? (isLandscape ? 288 : 180);
  const height = isLandscape ? Math.round(width * (9 / 16)) : Math.round(width * 1.5);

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
    <View onPress={() => props.onOpen(props.item.Id)} style={{ width, gap: 9 }}>
      <View
        class="rounded-md bg-card overflow-hidden"
        style={{ width, height, position: "relative" }}
      >
        {imageUrl ? (
          <Image src={imageUrl} class="object-cover" style={{ width, height }} />
        ) : (
          <View style={{ flex: 1, padding: 14, justifyContent: "flex-end" }}>
            <Text class="text-muted-foreground font-medium line-clamp-2" style={{ fontSize: 13 }}>
              {props.item.Name}
            </Text>
          </View>
        )}

        {progress > 0 && progress < 95 ? (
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
                width: `${progress}%`,
                height: 3,
                backgroundColor: "#f4f4f5",
                borderRadius: 99,
              }}
            />
          </View>
        ) : null}
      </View>

      <View style={{ gap: 2 }}>
        <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: 13 }}>
          {props.item.SeriesName ? `${props.item.SeriesName}` : props.item.Name}
        </Text>
        <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: 11 }}>
          {props.item.SeriesName && props.item.Type === "Episode"
            ? [subtitleParts[0], props.item.Name].filter(Boolean).join(" · ")
            : subtitleParts.join(" · ")}
        </Text>
      </View>
    </View>
  );
}
