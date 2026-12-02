import type { PluginClientContext } from "@getpaseo/plugin/client";

import { GitHubBoard } from "./client/board";
import { GITHUB_MARK } from "./client/github-mark";
import { OrgBoard } from "./client/org-board";
import { BOARD_SCREEN_ID, BOARD_TITLE, ORG_BOARD_SCREEN_ID, ORG_BOARD_TITLE } from "./client/screen";
import { BoardSettingsScreen } from "./client/settings-screen";
import { BoardSidebarItem } from "./client/sidebar-item";
import { BoardTimelineCard } from "./client/timeline";
import { BoardTimelineItemSchema } from "./shared/board";
import { BOARD_ITEM_TIMELINE_KIND, BOARD_ITEM_TIMELINE_VERSION } from "./shared/timeline";

export default function contribute(client: PluginClientContext) {
  // A static title: the screen's params are only what it was opened with, so a
  // title naming the open card would go stale at the first press.
  client.addScreen({ id: BOARD_SCREEN_ID, title: BOARD_TITLE, Component: GitHubBoard });
  client.addScreen({ id: ORG_BOARD_SCREEN_ID, title: ORG_BOARD_TITLE, Component: OrgBoard });
  /**
   * Renders the rows `sendToChatHandler` appends. The `kind`/`version` pair has
   * to match what the daemon wrote, which is why both sides import it from
   * `shared/timeline` instead of spelling it twice.
   *
   * Registered unconditionally, including for agents this board never launched:
   * the host only calls it for rows carrying this plugin's id and this kind, and
   * a transcript with no such row simply never reaches it.
   */
  client.addTimelineRenderer({
    kind: BOARD_ITEM_TIMELINE_KIND,
    version: BOARD_ITEM_TIMELINE_VERSION,
    schema: BoardTimelineItemSchema,
    Component: BoardTimelineCard,
  });
  client.addSidebarHeaderItem({
    id: BOARD_SCREEN_ID,
    title: BOARD_TITLE,
    Component: BoardSidebarItem,
  });
  client.addSettingsScreen({
    id: "board",
    title: "GitHub (illuwa)",
    icon: GITHUB_MARK,
    Component: BoardSettingsScreen,
  });
  client.addCommandCenterItem({
    id: "board-settings",
    title: "GitHub (illuwa) settings",
    icon: "Settings",
    keywords: ["github", "prompts", "templates", "login"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("board");
    },
  });
  client.addCommandCenterItem({
    id: "open-board",
    title: "Open GitHub (illuwa)",
    icon: GITHUB_MARK,
    keywords: ["github", "issues", "pull requests", "prs", "discussions"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: BOARD_SCREEN_ID });
    },
  });

  return () => {};
}
