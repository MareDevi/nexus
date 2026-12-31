import { reducedMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { mediaLayout, visibleCards } from "../../theme/media";
import { Scroll, signal, Text, View, type JSX, type ScrollRef } from "nsh";
import { Button } from "nsh-shadcn";

export interface HorizontalShelfProps {
  title: string;
  initialX?: number;
  onOffset?: (x: number) => void;
  action?: JSX.Element;
  cardWidth?: number;
  children: JSX.Element;
}

export function HorizontalShelf(props: HorizontalShelfProps) {
  let scrollRef: ScrollRef | null = null;
  let currentX = props.initialX ?? 0;
  let viewport = 0;
  let lastContentWidth = 0;
  let lastViewWidth = 0;
  const canScrollStart = signal((props.initialX ?? 0) > 2);
  const canScrollEnd = signal(false);
  const cardWidth = props.cardWidth ?? mediaLayout.poster.portrait;
  const step = () => visibleCards(viewport, cardWidth) * (cardWidth + mediaLayout.gap);

  function updateEdges(x: number, contentWidth: number, viewWidth: number) {
    lastContentWidth = contentWidth;
    lastViewWidth = viewWidth;
    const nextStart = x > 2;
    if (canScrollStart() !== nextStart) canScrollStart.set(nextStart);
    const nextEnd = contentWidth > 0 && viewWidth > 0 ? x + viewWidth < contentWidth - 2 : false;
    if (canScrollEnd() !== nextEnd) canScrollEnd.set(nextEnd);
  }

  function scrollBy(delta: number) {
    const maxScroll = Math.max(0, lastContentWidth - (lastViewWidth || viewport));
    const next = Math.max(0, Math.min(maxScroll, currentX + delta));
    currentX = next;
    scrollRef?.scrollTo({ x: next, animated: !reducedMotion() });
  }

  return (
    <View
      onLayout={e => {
        viewport = e.bounds.size.width;
        if (lastContentWidth > 0) updateEdges(currentX, lastContentWidth, viewport);
      }}
      style={{ width: "100%", gap: mediaLayout.headingGap }}
    >
      <View
        style={{
          paddingHorizontal: mediaLayout.gutter,
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: mediaLayout.gap,
        }}
      >
        <Text
          class="text-foreground font-semibold shrink-0"
          style={{ fontSize: mediaLayout.heading }}
        >
          {props.title}
        </Text>

        <View
          class="flex-1 min-w-0 flex-row items-center justify-end"
          style={{ gap: mediaLayout.actionGap }}
        >
          {props.action ? (
            <View class="flex-1 min-w-0 flex-row items-center justify-end overflow-hidden">
              {props.action}
            </View>
          ) : null}
          <View class="shrink-0 flex-row items-center" style={{ gap: mediaLayout.actionGap }}>
            <Button
              style={transition()}
              icon="chevron-left"
              variant="ghost"
              size="icon-xs"
              disabled={!canScrollStart()}
              accessibilityLabel={t("library.left", { title: props.title })}
              onPress={() => scrollBy(-step())}
            />
            <Button
              style={transition()}
              icon="chevron-right"
              variant="ghost"
              size="icon-xs"
              disabled={!canScrollEnd()}
              accessibilityLabel={t("library.right", { title: props.title })}
              onPress={() => scrollBy(step())}
            />
          </View>
        </View>
      </View>

      <Scroll
        ref={(r) => {
          scrollRef = r;
        }}
        horizontal
        contentOffset={{ x: currentX }}
        onScroll={e => {
          currentX = e.offset.x;
          updateEdges(e.offset.x, e.contentSize.width, e.size.width);
          props.onOffset?.(e.offset.x);
        }}
        scrollbar={false}
        smoothWheel
        fadingEdgeLength={{
          start: canScrollStart() ? mediaLayout.fade : 0,
          end: canScrollEnd() ? mediaLayout.fade : 0,
        }}
        onScrollEnd={(e) => {
          currentX = e.offset.x;
          updateEdges(e.offset.x, lastContentWidth, lastViewWidth);
        }}
      >
        <View
          onLayout={(e) => {
            updateEdges(currentX, e.bounds.size.width, lastViewWidth || viewport);
          }}
          style={{ flexDirection: "row", gap: mediaLayout.gap, paddingHorizontal: mediaLayout.gutter }}
        >
          {props.children}
        </View>
      </Scroll>
    </View>
  );
}
