import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CleanupBadge } from "./client/badge";
import { CLEANUP_TITLE, SCREEN_ID } from "./client/queries";
import { CleanupScreen } from "./client/screen";
import { CleanupSettingsScreen } from "./client/settings-screen";
import { CleanupSidebarItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: CLEANUP_TITLE, Component: CleanupScreen });
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: CLEANUP_TITLE, Component: CleanupSidebarItem });
  client.addSettingsScreen({ id: "cleanup", title: CLEANUP_TITLE, icon: "Archive", Component: CleanupSettingsScreen });
  client.addWorkspaceRowBadgeItem({
    id: "ttl",
    title: "세션 정리 예정",
    icon: "Archive",
    Component: CleanupBadge,
  });
  return () => {};
}
