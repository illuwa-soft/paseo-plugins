import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PRESET_TITLE, SCREEN_ID } from "./client/model";
import { PresetScreen } from "./client/screen";
import { PresetSidebarItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: PRESET_TITLE, Component: PresetScreen });
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: PRESET_TITLE, Component: PresetSidebarItem });
  return () => {};
}
