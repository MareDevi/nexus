import { reducedMotion, transition } from "../../theme/motion";
import { t } from "nsh/i18n";
import { mediaLayout, visibleCards } from "../../theme/media";
import { Scroll, Text, View, type JSX, type ScrollRef } from "nsh";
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
  const cardWidth = props.cardWidth ?? mediaLayout.poster.portrait;
  const step = () => visibleCards(viewport, cardWidth) * (cardWidth + mediaLayout.gap);

  function scrollBy(delta: number) {
    const next = Math.max(0, currentX + delta);
    currentX = next;
    scrollRef?.scrollTo({ x: next, animated: !reducedMotion() });
  }

  return (
    <View
      onLayout={e => { viewport = e.bounds.size.width; }}
      style={{ width: "100%", gap: mediaLayout.headingGap }}
    >
      <View
        style={{
          paddingHorizontal: mediaLayout.gutter,
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text class="text-foreground font-semibold" style={{ fontSize: mediaLayout.heading }}>
          {props.title}
        </Text>

        <View style={{ flexDirection: "row", alignItems: "center", gap: mediaLayout.actionGap }}>
          {props.action}
          <Button
            style={transition()}
            icon="chevron-left"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("library.left", { title: props.title })}
            onPress={() => scrollBy(-step())}
          />
          <Button
            style={transition()}
            icon="chevron-right"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={t("library.right", { title: props.title })}
            onPress={() => scrollBy(step())}
          />
        </View>
      </View>

      <Scroll
        ref={(r) => {
          scrollRef = r;
        }}
        horizontal
        contentOffset={{ x: currentX }}
        onScroll={e => props.onOffset?.(e.offset.x)}
        scrollbar={false}
        smoothWheel
        fadingEdgeLength={{ end: mediaLayout.fade }}
        onScrollEnd={(e) => {
          currentX = e.offset.x;
        }}
      >
        <View style={{ flexDirection: "row", gap: mediaLayout.gap, paddingHorizontal: mediaLayout.gutter }}>
          {props.children}
        </View>
      </Scroll>
    </View>
  );
}
