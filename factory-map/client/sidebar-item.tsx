import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { FACTORY_MAP_TITLE, SCREEN_ID } from "./model";

const FACTORY_MAP_ICON = "Map";

export function FactoryMapSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={FACTORY_MAP_ICON}
      label={FACTORY_MAP_TITLE}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}
