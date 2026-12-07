import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FACTORY_MAP_TITLE, SCREEN_ID } from "./client/model";
import { FactoryMapScreen } from "./client/screen";
import { FactoryMapSidebarItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: FACTORY_MAP_TITLE, Component: FactoryMapScreen });
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: FACTORY_MAP_TITLE, Component: FactoryMapSidebarItem });
  return () => {};
}
