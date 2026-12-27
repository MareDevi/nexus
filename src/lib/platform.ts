import { DeviceInfo } from "nexus-native";

const platform = DeviceInfo.platform();
export const platformName =
  platform === "windows" ? "Windows" :
  platform === "macos" ? "macOS" :
  platform === "linux" ? "Linux" : platform;
