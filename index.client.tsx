import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AntseedSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "antseed-settings",
    title: "Antseed",
    icon: "Network",
    Component: AntseedSettingsScreen,
  });

  return () => {};
}
