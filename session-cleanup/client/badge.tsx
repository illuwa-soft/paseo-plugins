import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import type { Preview, TreeRow } from "../shared/contracts";
import { usePreview } from "./queries";

const byPreview = new WeakMap<Preview, Map<string, TreeRow>>();

function workspaceRows(preview: Preview): Map<string, TreeRow> {
  const known = byPreview.get(preview);
  if (known) return known;
  const map = new Map(
    preview.projects.flatMap((project) =>
      project.rows.filter((row) => row.type === "workspace").map((row) => [row.id, row] as const),
    ),
  );
  byPreview.set(preview, map);
  return map;
}

/** Hours until the TTL would archive this workspace, or null when no forecast applies. */
export function hoursLeft(preview: Preview, workspaceId: string, now: number): number | null {
  const ttl = preview.thresholds.pinTtlHours;
  const row = workspaceRows(preview).get(workspaceId);
  if (ttl === null || !row || row.pinned || row.hours === null) return null;
  if (row.result !== "keep" || row.reason !== "ttl-not-reached") return null;
  const elapsed = Math.max(0, (now - new Date(preview.generatedAt).getTime()) / 3_600_000);
  return Math.max(0, ttl - row.hours - elapsed);
}

export function CleanupBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const { data } = usePreview();
  if (!data) return null;
  const left = hoursLeft(data, workspaceId, Date.now());
  if (left === null) return null;
  const label = left < 1 ? "곧 보관" : `${Math.ceil(left)}시간 뒤 보관`;
  return <WorkspaceRowBadge icon="Archive" label={label} tone={left < 3 ? "warning" : "muted"} />;
}
