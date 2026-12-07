import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { CLEANUP_TITLE, SCREEN_ID } from "./queries";

const CLEANUP_ICON = "Archive";

export function CleanupSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={CLEANUP_ICON}
      label={CLEANUP_TITLE}
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}
