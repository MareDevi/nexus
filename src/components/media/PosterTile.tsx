import { Image, Text, View } from "nsh";
import { buildEmbyImageUrl, type EmbyMediaItem } from "../../lib/emby/media";

export interface PosterTileProps {
  item: EmbyMediaItem;
  serverUrl: string;
  onOpen: (itemId: string) => void;
}

export function PosterTile(props: PosterTileProps) {
  const posterTag = props.item.ImageTags?.Primary;
  const posterUrl = posterTag
    ? buildEmbyImageUrl(props.serverUrl, props.item.Id, "Primary", posterTag, 400)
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
    <View onPress={() => props.onOpen(props.item.Id)} style={{ width: 152, gap: 8 }}>
        <View
          class="rounded-md bg-card border border-border overflow-hidden"
          style={{ width: 152, height: 224, position: "relative" }}
        >
          {posterUrl ? (
            <Image
              src={posterUrl}
              class="object-cover"
              style={{ width: 152, height: 224 }}
            />
          ) : (
            <View
              style={{
                flex: 1,
                padding: 12,
                justifyContent: "flex-end",
              }}
            >
              <Text class="text-muted-foreground font-medium" style={{ fontSize: 12 }}>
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
                backgroundColor: "rgba(255,255,255,0.22)",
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
          <Text
            class="text-foreground font-medium line-clamp-1"
            style={{ fontSize: 13 }}
          >
            {props.item.SeriesName ?? props.item.Name}
          </Text>
          {subtitleParts.length > 0 ? (
            <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: 11 }}>
              {subtitleParts.join(" · ")}
            </Text>
          ) : null}
        </View>
    </View>
  );
}
