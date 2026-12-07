import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CleanupBadge } from "./client/badge";
import { SCREEN_ID } from "./client/queries";
import { CleanupScreen } from "./client/screen";
import { CleanupSettingsScreen } from "./client/settings-screen";
import { CleanupSidebarItem } from "./client/sidebar-item";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: "세션 정리", Component: CleanupScreen });
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: "세션 정리", Component: CleanupSidebarItem });
  client.addSettingsScreen({ id: "cleanup", title: "세션 정리", icon: "Archive", Component: CleanupSettingsScreen });
  client.addWorkspaceRowBadgeItem({
    id: "ttl",
    title: "세션 정리 예정",
    icon: "Archive",
    Component: CleanupBadge,
  });
  return () => {};
}
