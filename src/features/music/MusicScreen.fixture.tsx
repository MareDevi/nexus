import { mount, signal, View } from "nsh";
import { Button } from "nsh-shadcn";
import { FloatingNav } from "../../components/FloatingNav";
import { MusicScreen } from "./MusicScreen";
import { albums } from "./store";

const showMusic = signal(false);

mount(() => (
  <View class="flex-1 flex-col bg-background">
    <FloatingNav
      route="home"
      showMusic={showMusic()}
      onNavigate={() => {}}
      onServerSwitched={() => {}}
      onAddServer={() => {}}
      onOpenSearch={() => {}}
    />
    <View class="flex-row items-center gap-2 p-2">
      <Button label="toggle-music" size="sm" onPress={() => showMusic.set(!showMusic())} />
      <Button
        label="seed-albums"
        size="sm"
        onPress={() =>
          albums.set([
            {
              Id: "alb-1",
              Name: "Test Album",
              Type: "MusicAlbum",
              ProductionYear: 2024,
              Artists: ["Test Artist"],
              ChildCount: 2,
            },
          ])
        }
      />
    </View>
    <View class="flex-1" style={{ flex: 1, position: "relative" }}>
      <MusicScreen />
    </View>
  </View>
));
