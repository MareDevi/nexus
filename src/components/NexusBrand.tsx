import { Image, Text, View } from "nsh";
import logo from "../../assets/nexus.png";

export function NexusBrand() {
  return (
    <View class="flex-row items-center gap-2">
      <View class="w-8 h-8 rounded-lg overflow-hidden">
        <Image src={logo} class="w-full h-full object-contain" />
      </View>
      <Text class="text-foreground font-semibold text-base">Nexus</Text>
    </View>
  );
}
