import { cardFeedback, posterHoverMotion, reducedMotion, springs, transition } from "../../theme/motion";
import { mediaLayout, posterHeight } from "../../theme/media";
import { Image, signal, Text, View, windowSize } from "nsh";
import type { MediaCard, MergedWorkSource, SourceIdentity } from "../../sources/catalog";
import {
  posterPairKey,
  type PosterOrigin,
  type PosterPair,
  type PosterRoute,
} from "./posterMotion";

export type { PosterOrigin, PosterPair, PosterRoute };

export function posterTransition(key: string | undefined, direction: "enter" | "return") {
  if (!key || reducedMotion()) return {};
  const spring = direction === "return" ? springs.spatial.returnFast : springs.spatial.standard;
  return {
    sharedElement: key,
    sharedResize: "scale",
    sharedTransition: {
      type: "spring",
      stiffness: spring.stiffness,
      damping: spring.damping,
      mass: spring.mass,
    },
  } as const;
}

export interface PosterNavigation {
  onOpenDetail: (
    itemId: string,
    section?: string,
    poster?: PosterPair,
    route?: PosterRoute,
    targetSource?: SourceIdentity,
    mergedSources?: MergedWorkSource[],
  ) => void;
  restorePoster?: (route: PosterRoute, section: string, itemId: string) => PosterOrigin | undefined;
}

export interface PosterTileProps {
  item: MediaCard;
  variant?: "portrait" | "landscape";
  width?: number;
  route?: PosterRoute;
  section?: string;
  pairPoster?: boolean;
  restorePoster?: PosterNavigation["restorePoster"];
  onOpen: PosterNavigation["onOpenDetail"];
}

export function PosterTile(props: PosterTileProps) {
  const route = props.route ?? "home";
  const restore = props.section ? props.restorePoster?.(route, props.section, props.item.id) : undefined;
  let target: { focus(): void } | undefined;
  const { poster, progress: bar } = mediaLayout;
  const isLandscape = props.variant === "landscape";
  const width = () => props.width ?? (isLandscape ? poster.landscape : poster.portrait);
  const height = () => posterHeight(width(), isLandscape);

  const imageUrl = props.item.image(props.variant ?? "portrait");
  const key = props.pairPoster && props.section && !isLandscape && imageUrl
    ? posterPairKey(route, props.section, props.item.id, "portrait")
    : undefined;
  const previous = restore?.poster;
  const ready = key ? signal(previous?.key === key && previous.image === imageUrl) : undefined;
  const hovered = signal(false);
  const pressed = signal(false);
  const hoverMotion = posterHoverMotion(hovered, pressed);

  function open() {
    hovered.set(false);
    pressed.set(false);
    const poster = key && imageUrl && ready?.() && !reducedMotion()
      ? { key, image: imageUrl, viewport: windowSize() }
      : undefined;
    props.onOpen(
      props.item.id,
      props.section,
      poster,
      route,
      props.item.sourceRef,
      props.item.mergedSources,
    );
  }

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
      ref={restore ? node => { target = node; } : undefined}
      onLayout={restore ? () => {
        target?.focus();
        target = undefined;
      } : undefined}
      onPress={open}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => {
        hovered.set(false);
        pressed.set(false);
      }}
      onPressDown={() => pressed.set(true)}
      onPressUp={() => pressed.set(false)}
      hoverStyle={cardFeedback.hover}
      activeStyle={cardFeedback.pressed}
      focusVisibleStyle={cardFeedback.focus}
      style={{ width: width(), gap: poster.gap, ...transition("opacity") }}
    >
      <View
        class="rounded-md bg-card overflow-hidden"
        style={{ width: width(), height: height() }}
        {...posterTransition(ready?.() ? key : undefined, "return")}
      >
        {imageUrl ? (
          <Image
            src={imageUrl}
            class="object-cover"
            style={{ width: width(), height: height(), ...hoverMotion.style }}
            onLoad={ready ? () => ready.set(true) : undefined}
            onError={ready ? () => ready.set(false) : undefined}
          />
        ) : (
          <View style={{ flex: 1, padding: poster.fallbackInset, justifyContent: "flex-end" }}>
            <Text class="text-muted-foreground font-medium line-clamp-2" style={{ fontSize: poster.title }}>
              {props.item.title}
            </Text>
          </View>
        )}
      </View>

      {progress > 0 && progress < 95 ? (
        <View
          style={{
            position: "absolute",
            left: bar.inset,
            right: bar.inset,
            top: height() - bar.inset - bar.height,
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
