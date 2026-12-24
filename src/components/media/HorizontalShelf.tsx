import { Scroll, Text, View, type JSX, type ScrollRef } from "nsh";
import { Button } from "nsh-shadcn";

export interface HorizontalShelfProps {
  title: string;
  action?: JSX.Element;
  stepPx?: number;
  children: JSX.Element;
}

export function HorizontalShelf(props: HorizontalShelfProps) {
  let scrollRef: ScrollRef | null = null;
  let currentX = 0;
  const step = props.stepPx ?? 640;

  function scrollBy(delta: number) {
    const next = Math.max(0, currentX + delta);
    currentX = next;
    scrollRef?.scrollTo({ x: next, animated: true });
  }

  return (
    <View style={{ width: "100%", gap: 14 }}>
      <View
        class="px-8"
        style={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text class="text-foreground font-semibold" style={{ fontSize: 16 }}>
          {props.title}
        </Text>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {props.action}
          <Button
            icon="chevron-left"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={`向左滚动${props.title}`}
            onPress={() => scrollBy(-step)}
          />
          <Button
            icon="chevron-right"
            variant="ghost"
            size="icon-xs"
            accessibilityLabel={`向右滚动${props.title}`}
            onPress={() => scrollBy(step)}
          />
        </View>
      </View>

      <Scroll
        ref={(r) => {
          scrollRef = r;
        }}
        horizontal
        scrollbar={false}
        smoothWheel
        fadingEdgeLength={{ end: 40 }}
        onScrollEnd={(e) => {
          currentX = e.offset.x;
        }}
      >
        <View style={{ flexDirection: "row", gap: 20, paddingLeft: 32, paddingRight: 32 }}>
          {props.children}
        </View>
      </Scroll>
    </View>
  );
}
