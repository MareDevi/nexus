import { mount, signal, View } from "nsh";
import { Button } from "nsh-shadcn";
import { FloatingNav } from "./FloatingNav";

const pureMusicOnly = signal(true);

mount(() => (
  <View class="flex-1 bg-background">
    <FloatingNav
      route="music"
      pureMusicOnly={pureMusicOnly()}
      showMusic
      serverName="Music Server"
      onNavigate={() => {}}
      onServerSwitched={() => {}}
      onAddServer={() => {}}
      onOpenSearch={() => {}}
    />
    <Button label="toggle-pure" size="sm" onPress={() => pureMusicOnly.set(!pureMusicOnly())} />
  </View>
));
