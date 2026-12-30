import { mount, signal, Text, View } from "nsh";
import { HorizontalShelf } from "../../components/media/HorizontalShelf";
import { SeasonSelector } from "./SeasonSelector";

const MANY_SEASONS = Array.from({ length: 25 }, (_, i) => i + 1);
const FEW_SEASONS = [1, 2, 3, 0];

const activeMany = signal(12);
const activeFew = signal(1);

mount(() => (
  <View class="w-full flex-row items-start px-8 gap-8">
    <View testID="left-column" class="flex-1 min-w-0 gap-8">
      <HorizontalShelf
        title="Episodes (50)"
        action={
          <SeasonSelector
            seasons={MANY_SEASONS}
            activeSeason={activeMany()}
            onSelectSeason={(num) => activeMany.set(num)}
          />
        }
      >
        <View class="w-64 h-36 bg-card">
          <Text testID="many-active">{`Active many: ${activeMany()}`}</Text>
        </View>
      </HorizontalShelf>

      <HorizontalShelf
        title="Few Seasons"
        action={
          <SeasonSelector
            seasons={FEW_SEASONS}
            activeSeason={activeFew()}
            onSelectSeason={(num) => activeFew.set(num)}
          />
        }
      >
        <View class="w-64 h-36 bg-card">
          <Text testID="few-active">{`Active few: ${activeFew()}`}</Text>
        </View>
      </HorizontalShelf>
    </View>

    <View testID="right-column" class="w-72 border-l border-border pl-8">
      <Text>Media specs</Text>
    </View>
  </View>
));
