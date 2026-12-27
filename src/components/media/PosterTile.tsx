import { cardFeedback, transition } from "../../theme/motion";
import { mediaLayout, posterHeight } from "../../theme/media";
import { Image, Text, View } from "nsh";
import type { MediaCard } from "../../sources/catalog";

export interface PosterTileProps {
  item: MediaCard;
  variant?: "portrait" | "landscape";
  width?: number;
  onOpen: (itemId: string) => void;
}

export function PosterTile(props: PosterTileProps) {
  const { poster, progress: bar } = mediaLayout;
  const isLandscape = props.variant === "landscape";
  const width = props.width ?? (isLandscape ? poster.landscape : poster.portrait);
  const height = posterHeight(width, isLandscape);

  const imageUrl = props.item.image(props.variant ?? "portrait");

  const progress = Math.min(100, Math.max(0, Math.round(props.item.progress ?? 0)));
  const subtitleParts: string[] = [];
  if (props.item.kind === "episode" && props.item.season != null && props.item.episode != null) {
    subtitleParts.push(
      `S${props.item.season} · E${String(props.item.episode).padStart(2, "0")}`,
    );
  } else if (props.item.year) {
    subtitleParts.push(String(props.item.year));
  }
  if (props.item.rating) {
    subtitleParts.push(`★ ${props.item.rating.toFixed(1)}`);
  }

  return (
    <View
      focusable
      accessibilityLabel={props.item.title}
      onPress={() => props.onOpen(props.item.id)}
      hoverStyle={cardFeedback.hover}
      activeStyle={cardFeedback.pressed}
      focusVisibleStyle={cardFeedback.focus}
      style={{ width, gap: poster.gap, ...transition("opacity") }}
    >
      <View
        class="rounded-md bg-card overflow-hidden"
        style={{ width, height, position: "relative" }}
      >
        {imageUrl ? (
          <Image src={imageUrl} class="object-cover" style={{ width, height }} />
        ) : (
          <View style={{ flex: 1, padding: poster.fallbackInset, justifyContent: "flex-end" }}>
            <Text class="text-muted-foreground font-medium line-clamp-2" style={{ fontSize: poster.title }}>
              {props.item.title}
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
          {props.item.series ? `${props.item.series}` : props.item.title}
        </Text>
        <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: poster.caption }}>
          {props.item.series && props.item.kind === "episode"
            ? [subtitleParts[0], props.item.title].filter(Boolean).join(" · ")
            : subtitleParts.join(" · ")}
        </Text>
      </View>
    </View>
  );
}
