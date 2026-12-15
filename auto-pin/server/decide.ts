import type { JsonValue } from "./host-types";

/** Workspace metadata key; its presence means the workspace was already handled once. */
export const SEEN_KEY = "auto-pin.seenAt";

/** Hub's first instruction to an automated session; it is an API prompt, not a person typing. */
export const AUTOMATED_PREFIX = "Hub execution:";

export type TimelineLike = { type: string; text?: string };
export type AgentLike = { background: boolean; workspaceId: string | null };
export type WorkspaceLike = {
  pinnedAt: string | null | undefined;
  metadata: Readonly<Record<string, JsonValue>> | null | undefined;
};

/**
 * The daemon rewrites agent messages, notifications and schedules into `tool_call`
 * rows, so a `user_message` that is left was typed by a person, except Hub's
 * first prompt.
 */
export function hasHumanMessage(items: readonly TimelineLike[]): boolean {
  return items.some(
    (item) =>
      item.type === "user_message" &&
      typeof item.text === "string" &&
      !item.text.trimStart().startsWith(AUTOMATED_PREFIX),
  );
}

export const isSeen = (workspace: WorkspaceLike): boolean =>
  workspace.metadata?.[SEEN_KEY] !== undefined;

/** True when reading the agent's timeline can still change the outcome. */
export function worthInspecting(agent: AgentLike, workspace: WorkspaceLike): boolean {
  return !agent.background && agent.workspaceId !== null && !isSeen(workspace);
}

export type Decision =
  | { action: "skip" }
  /** Leave the marker first; pin only when the workspace is not pinned yet. */
  | { action: "mark"; pin: boolean };

export function decide(input: {
  agent: AgentLike;
  items: readonly TimelineLike[];
  workspace: WorkspaceLike;
}): Decision {
  const { agent, items, workspace } = input;
  if (!worthInspecting(agent, workspace)) return { action: "skip" };
  if (!hasHumanMessage(items)) return { action: "skip" };
  return { action: "mark", pin: !workspace.pinnedAt };
}
