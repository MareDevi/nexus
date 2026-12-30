import { Scroll, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Select } from "nsh-shadcn";
import { transition } from "../../theme/motion";

export const SEASON_PILL_MAX = 6;

export function formatSeasonLabel(num: number): string {
  return num === 0 ? t("detail.specials") : t("detail.seasonNumber", { number: num });
}

export interface SeasonSelectorProps {
  seasons: number[];
  activeSeason: number;
  onSelectSeason: (season: number) => void;
}

export function SeasonSelector(props: SeasonSelectorProps) {
  if (props.seasons.length <= 1) return null;

  if (props.seasons.length > SEASON_PILL_MAX) {
    const items = props.seasons.map((num) => ({
      value: String(num),
      title: formatSeasonLabel(num),
    }));
    return (
      <View class="mr-1.5">
        <Select
          items={items}
          value={String(props.activeSeason)}
          size="sm"
          onValueChange={(e) => {
            if (e.value === null) return;
            const parsed = Number(e.value);
            if (!Number.isNaN(parsed)) {
              props.onSelectSeason(parsed);
            }
          }}
        />
      </View>
    );
  }

  return (
    <View class="max-w-full min-w-0 mr-1.5">
      <Scroll horizontal scrollbar={false} smoothWheel class="max-w-full">
        <View class="flex-row items-center gap-1">
          {props.seasons.map((num) => (
            <Button
              style={transition()}
              label={formatSeasonLabel(num)}
              size="sm"
              variant={props.activeSeason === num ? "secondary" : "ghost"}
              onPress={() => props.onSelectSeason(num)}
            />
          ))}
        </View>
      </Scroll>
    </View>
  );
}
