import { Platform } from "react-native";

declare const window: { location: { assign(url: string): void } };

/** Opens the workspace's agent tab, even when the host has not yet loaded the agent into its store. */
export function openChatOnWeb(serverId: string, workspaceId: string, agentId: string): boolean {
  if (Platform.OS !== "web" || !/^[a-zA-Z0-9_-]+$/.test(workspaceId)) return false;
  window.location.assign(`/h/${encodeURIComponent(serverId)}/workspace/${workspaceId}?open=${encodeURIComponent(`agent:${agentId}`)}`);
  return true;
}
