import { View, windowSize } from "nsh";
import { Skeleton } from "nsh-shadcn";
import { ShimmerOverlay } from "../AmbientGlow";
import { heroBannerHeight, uiLayout } from "../../theme/layout";
import { mediaLayout, posterHeight, visibleCards } from "../../theme/media";

export function shelfSkeletonCount(
  viewportWidth: number,
  cardWidth: number,
  horizontalPadding: number = mediaLayout.gutter,
): number {
  const usable = Math.max(cardWidth, viewportWidth - horizontalPadding * 2);
  return Math.max(2, Math.ceil(usable / (cardWidth + mediaLayout.gap)) + 1);
}

export function gridSkeletonCount(
  viewportWidth: number,
  viewportHeight: number,
  tileWidth: number,
  headerReserve: number = uiLayout.skeleton.gridHeaderReserve,
): number {
  const cols = visibleCards(viewportWidth, mediaLayout.poster.portrait);
  const rowHeight =
    posterHeight(Math.max(1, tileWidth)) +
    uiLayout.skeleton.gridRowCaptionHeight +
    mediaLayout.gap;
  const availableHeight = Math.max(rowHeight, viewportHeight - headerReserve);
  const rows = Math.max(
    uiLayout.skeleton.gridMinRows,
    Math.ceil(availableHeight / rowHeight),
  );
  return Math.min(uiLayout.skeleton.gridMaxCount, cols * rows);
}

function ShelfSkeleton(props: { cardWidth: number; landscape?: boolean }) {
  const count = () => shelfSkeletonCount(windowSize().width, props.cardWidth);
  const cardHeight = () => posterHeight(props.cardWidth, props.landscape);
  const primaryCaptionW = Math.round(props.cardWidth * uiLayout.skeleton.captionPrimaryRatio);
  const secondaryCaptionW = Math.round(props.cardWidth * uiLayout.skeleton.captionSecondaryRatio);

  return (
    <View class="px-8 gap-3.5 overflow-hidden">
      <Skeleton
        class="rounded-sm"
        style={{
          width: uiLayout.skeleton.shelfTitleWidth,
          height: uiLayout.skeleton.shelfTitleHeight,
        }}
      />
      <View class="flex-row overflow-hidden" style={{ gap: mediaLayout.gap }}>
        {Array.from({ length: count() }, () => (
          <View class="shrink-0" style={{ width: props.cardWidth, gap: mediaLayout.poster.gap }}>
            <Skeleton
              class="rounded-md"
              style={{ width: props.cardWidth, height: cardHeight() }}
            />
            <View class="gap-1.5">
              <Skeleton
                class="rounded-sm"
                style={{ width: primaryCaptionW, height: uiLayout.skeleton.captionPrimaryHeight }}
              />
              <Skeleton
                class="rounded-sm"
                style={{ width: secondaryCaptionW, height: uiLayout.skeleton.captionSecondaryHeight }}
              />
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

export function HomeSkeleton() {
  const heroH = () => heroBannerHeight(windowSize().height);

  return (
    <View class="w-full gap-9">
      <View
        class="w-full bg-muted/20 justify-end px-8 pb-12 overflow-hidden"
        style={{ height: heroH(), position: "relative" }}
      >
        <ShimmerOverlay />
        <View class="w-full gap-3.5">
          <Skeleton
            class="rounded-sm"
            style={{
              width: "100%",
              maxWidth: uiLayout.skeleton.heroMetaWidth,
              height: uiLayout.skeleton.heroMetaHeight,
            }}
          />
          <Skeleton
            class="rounded-md"
            style={{
              width: "100%",
              maxWidth: uiLayout.skeleton.heroTitleWidth,
              height: uiLayout.skeleton.heroTitleHeight,
            }}
          />
          <Skeleton
            class="rounded-sm"
            style={{
              width: "100%",
              maxWidth: uiLayout.skeleton.heroOverviewWidth,
              height: uiLayout.skeleton.heroOverviewHeight,
            }}
          />
          <View class="flex-row items-center gap-3 pt-1">
            <Skeleton
              class="rounded-md"
              style={{
                width: uiLayout.skeleton.heroButtonPrimaryWidth,
                height: uiLayout.skeleton.heroButtonHeight,
              }}
            />
            <Skeleton
              class="rounded-md"
              style={{
                width: uiLayout.skeleton.heroButtonSecondaryWidth,
                height: uiLayout.skeleton.heroButtonHeight,
              }}
            />
          </View>
        </View>
      </View>

      <ShelfSkeleton cardWidth={mediaLayout.poster.landscape} landscape />
      <ShelfSkeleton cardWidth={mediaLayout.poster.portrait} />
    </View>
  );
}

export function PosterGridSkeleton(props: { tileWidth: number }) {
  const count = () =>
    gridSkeletonCount(windowSize().width, windowSize().height, props.tileWidth);
  const tileH = () => posterHeight(props.tileWidth);
  const primaryW = () =>
    Math.round(props.tileWidth * uiLayout.skeleton.captionPrimaryRatio);
  const secondaryW = () =>
    Math.round(props.tileWidth * uiLayout.skeleton.captionSecondaryRatio);

  return (
    <View class="w-full flex-row flex-wrap" style={{ gap: mediaLayout.gap }}>
      {Array.from({ length: count() }, () => (
        <View style={{ width: props.tileWidth, gap: mediaLayout.poster.gap }}>
          <Skeleton
            class="rounded-md"
            style={{ width: props.tileWidth, height: tileH() }}
          />
          <View class="gap-1.5">
            <Skeleton
              class="rounded-sm"
              style={{ width: primaryW(), height: uiLayout.skeleton.captionPrimaryHeight }}
            />
            <Skeleton
              class="rounded-sm"
              style={{ width: secondaryW(), height: uiLayout.skeleton.captionSecondaryHeight }}
            />
          </View>
        </View>
      ))}
    </View>
  );
}

export function DetailSkeleton() {
  const heroH = () => heroBannerHeight(windowSize().height);

  return (
    <View class="w-full gap-9">
      <View
        class="w-full bg-muted/20 justify-end px-8 pt-24 pb-10 gap-6 overflow-hidden"
        style={{ minHeight: heroH(), position: "relative" }}
      >
        <ShimmerOverlay />
        <View class="flex-row items-end gap-7">
          <Skeleton
            class="rounded-md shrink-0"
            style={{
              width: uiLayout.skeleton.detailPosterWidth,
              height: uiLayout.skeleton.detailPosterHeight,
            }}
          />
          <View class="flex-1 min-w-0 gap-3">
            <Skeleton
              class="rounded-md"
              style={{
                width: "100%",
                maxWidth: uiLayout.skeleton.heroTitleWidth,
                height: uiLayout.skeleton.heroTitleHeight,
              }}
            />
            <Skeleton
              class="rounded-sm"
              style={{
                width: "100%",
                maxWidth: uiLayout.skeleton.heroMetaWidth,
                height: uiLayout.skeleton.heroMetaHeight,
              }}
            />
            <View class="w-full gap-2 pt-1">
              <Skeleton
                class="rounded-sm"
                style={{
                  width: "100%",
                  maxWidth: uiLayout.skeleton.detailOverviewWidth,
                  height: uiLayout.skeleton.heroOverviewHeight,
                }}
              />
              <Skeleton
                class="rounded-sm"
                style={{
                  width: "100%",
                  maxWidth: uiLayout.skeleton.detailOverviewShortWidth,
                  height: uiLayout.skeleton.heroOverviewHeight,
                }}
              />
            </View>
            <View class="flex-row items-center gap-2.5 pt-2">
              <Skeleton
                class="rounded-md"
                style={{
                  width: uiLayout.skeleton.heroButtonPrimaryWidth,
                  height: uiLayout.skeleton.heroButtonHeight,
                }}
              />
              <Skeleton
                class="rounded-md"
                style={{
                  width: uiLayout.skeleton.heroButtonSecondaryWidth,
                  height: uiLayout.skeleton.heroButtonHeight,
                }}
              />
            </View>
          </View>
        </View>

        <View class="w-full flex-row gap-4">
          <View class="flex-1">
            <Skeleton class="w-full rounded-md" style={{ height: uiLayout.skeleton.detailTrackHeight }} />
          </View>
          <View class="flex-1">
            <Skeleton class="w-full rounded-md" style={{ height: uiLayout.skeleton.detailTrackHeight }} />
          </View>
          <View class="flex-1">
            <Skeleton class="w-full rounded-md" style={{ height: uiLayout.skeleton.detailTrackHeight }} />
          </View>
        </View>
      </View>

      <ShelfSkeleton cardWidth={mediaLayout.poster.episode} landscape />
    </View>
  );
}
