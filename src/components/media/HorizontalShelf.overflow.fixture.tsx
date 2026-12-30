import { mount, Text, View } from "nsh";
import { Button } from "nsh-shadcn";
import { HorizontalShelf } from "./HorizontalShelf";

const SEASONS = Array.from({ length: 25 }, (_, i) => i + 1);

mount(() => (
  <View class="w-full flex-row items-start px-8 gap-8">
    <View testID="left-column" class="flex-1 min-w-0 gap-8">
      <HorizontalShelf
        title="Episodes (50)"
        action={
          <View testID="season-actions" class="flex-row gap-1 mr-1.5">
            {SEASONS.map((num) => (
              <Button
                label={`Season ${num}`}
                size="sm"
                variant={num === 12 ? "secondary" : "ghost"}
                onPress={() => {}}
              />
            ))}
          </View>
        }
      >
        <View class="w-64 h-36 bg-card">
          <Text>E01</Text>
        </View>
      </HorizontalShelf>
    </View>

    <View testID="right-column" class="w-72 border-l border-border pl-8">
      <Text>Media specs</Text>
    </View>
  </View>
));
