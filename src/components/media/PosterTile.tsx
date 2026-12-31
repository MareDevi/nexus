import { cardFeedback, posterCardFeedback, reducedMotion, springs, transition } from "../../theme/motion";
import { mediaLayout, posterHeight } from "../../theme/media";
import { Image, signal, Text, untracked, View, windowSize } from "nsh";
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
  item: MediaCard | (() => MediaCard);
  variant?: "portrait" | "landscape";
  width?: number | (() => number);
  route?: PosterRoute;
  section?: string;
  pairPoster?: boolean | (() => boolean);
  restorePoster?: PosterNavigation["restorePoster"];
  onOpen: PosterNavigation["onOpenDetail"];
}

function formatPosterCaption(item: MediaCard): string {
  const subtitleParts: string[] = [];
  if (item.kind === "episode" && item.season != null && item.episode != null) {
    subtitleParts.push(
      `S${item.season} · E${String(item.episode).padStart(2, "0")}`,
    );
  } else if (item.year) {
    subtitleParts.push(String(item.year));
  }
  if (item.rating) {
    subtitleParts.push(`★ ${item.rating.toFixed(1)}`);
  }
  return item.series && item.kind === "episode"
    ? [subtitleParts[0], item.title].filter(Boolean).join(" · ")
    : subtitleParts.join(" · ");
}

export function PosterTile(props: PosterTileProps) {
  const route = props.route ?? "home";
  const getItem = (): MediaCard => (typeof props.item === "function" ? props.item() : props.item);
  const initialItem = untracked(getItem);
  const restore = props.section ? props.restorePoster?.(route, props.section, initialItem.id) : undefined;
  let target: { focus(): void } | undefined;
  const { poster, progress: bar } = mediaLayout;
  const isLandscape = props.variant === "landscape";
  const width = () => {
    const w = typeof props.width === "function" ? props.width() : props.width;
    return w ?? (isLandscape ? poster.landscape : poster.portrait);
  };
  const height = () => posterHeight(width(), isLandscape);
  const imageUrl = () => getItem().image(props.variant ?? "portrait");
  const pairEnabled = () =>
    typeof props.pairPoster === "function" ? props.pairPoster() : Boolean(props.pairPoster);
  const canPair = Boolean(props.section && !isLandscape && props.pairPoster !== false);
  const key = () => {
    if (!canPair || !pairEnabled()) return undefined;
    const url = imageUrl();
    return url ? posterPairKey(route, props.section!, getItem().id, "portrait") : undefined;
  };

  const initialUrl = initialItem.image(props.variant ?? "portrait");
  const initialKey = canPair && untracked(pairEnabled) && initialUrl
    ? posterPairKey(route, props.section!, initialItem.id, "portrait")
    : undefined;
  const previous = restore?.poster;
  const loadedUrl = canPair
    ? signal<string | null>(
        previous && initialKey && previous.key === initialKey && previous.image === initialUrl
          ? initialUrl
          : null,
      )
    : undefined;
  const isReady = () => {
    const url = imageUrl();
    return Boolean(url && loadedUrl && loadedUrl() === url);
  };

  function open() {
    const item = getItem();
    const url = item.image(props.variant ?? "portrait");
    const k = key();
    const posterPair = k && url && loadedUrl?.() === url && !reducedMotion()
      ? { key: k, image: url, viewport: windowSize() }
      : undefined;
    props.onOpen(
      item.id,
      props.section,
      posterPair,
      route,
      item.sourceRef,
      item.mergedSources,
    );
  }

  const progress = () => Math.min(100, Math.max(0, Math.round(getItem().progress ?? 0)));

  return (
    <View
      focusable
      accessibilityLabel={getItem().title}
      ref={restore ? node => { target = node; } : undefined}
      onLayout={restore ? () => {
        target?.focus();
        target = undefined;
      } : undefined}
      onPress={open}
      hoverStyle={reducedMotion() ? cardFeedback.hover : posterCardFeedback.hover}
      activeStyle={reducedMotion() ? cardFeedback.pressed : posterCardFeedback.pressed}
      focusVisibleStyle={cardFeedback.focus}
      style={{ width: width(), gap: poster.gap, ...transition("opacity, transform") }}
    >
      <View
        class="rounded-md bg-card overflow-hidden"
        style={{ width: width(), height: height() }}
        {...(canPair ? posterTransition(isReady() ? key() : undefined, "return") : {})}
      >
        {imageUrl() ? (
          <Image
            src={imageUrl()!}
            class="object-cover"
            style={{ width: width(), height: height() }}
            onLoad={loadedUrl ? () => loadedUrl.set(imageUrl()) : undefined}
            onError={loadedUrl ? () => loadedUrl.set(null) : undefined}
          />
        ) : (
          <View style={{ flex: 1, padding: poster.fallbackInset, justifyContent: "flex-end" }}>
            <Text class="text-muted-foreground font-medium line-clamp-2" style={{ fontSize: poster.title }}>
              {getItem().title}
            </Text>
          </View>
        )}
      </View>

      {progress() > 0 && progress() < 95 ? (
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
              width: `${progress()}%`,
              height: bar.height,
              backgroundColor: bar.fill,
              borderRadius: bar.radius,
            }}
          />
        </View>
      ) : null}

      <View style={{ gap: poster.captionGap }}>
        <Text class="text-foreground font-medium line-clamp-1" style={{ fontSize: poster.title }}>
          {getItem().series ? `${getItem().series}` : getItem().title}
        </Text>
        <Text class="text-muted-foreground line-clamp-1" style={{ fontSize: poster.caption }}>
          {formatPosterCaption(getItem())}
        </Text>
      </View>
    </View>
  );
}
