import type { Counts, Preview, ProjectTree, TreeRow } from "../shared/contracts";
import type { Explain } from "./planner";

export const ORPHAN_PROJECT = "(목록 밖 워크스페이스)";

type Workspace = Explain["workspaces"][number];
type Agent = Explain["agents"][number];

const byVerdictThenName = (a: { result: string; name: string }, b: { result: string; name: string }) =>
  Number(a.result !== "archive") - Number(b.result !== "archive") || a.name.localeCompare(b.name);

export function countRows(rows: readonly Pick<TreeRow, "type" | "result" | "pinned">[]): Counts {
  const counts: Counts = {
    agentsArchive: 0,
    agentsKeep: 0,
    agentsResume: 0,
    workspacesArchive: 0,
    workspacesKeep: 0,
    pinned: 0,
  };
  rows.forEach((row) => {
    if (row.type === "agent") {
      if (row.result === "archive") counts.agentsArchive += 1;
      else if (row.result === "resume") counts.agentsResume += 1;
      else counts.agentsKeep += 1;
    } else {
      if (row.result === "archive") counts.workspacesArchive += 1;
      else counts.workspacesKeep += 1;
      if (row.pinned) counts.pinned += 1;
    }
  });
  return counts;
}

/**
 * Project → workspace (children nested under parentWorkspaceId) → agent, flattened depth-first.
 * Each workspace appears once even when the parent links form a cycle.
 */
export function buildPreview(plan: Explain): Preview {
  const workspaces = new Map(plan.workspaces.map((ws) => [ws.id, ws]));
  const children = new Map<string, Workspace[]>();
  const roots = new Map<string, Workspace[]>();
  plan.workspaces.forEach((ws) => {
    const parent = ws.parentWorkspaceId;
    if (parent && parent !== ws.id && workspaces.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), ws]);
    } else {
      const project = ws.project || "(프로젝트 없음)";
      roots.set(project, [...(roots.get(project) ?? []), ws]);
    }
  });
  const agentsByWorkspace = new Map<string, Agent[]>();
  const orphans: Agent[] = [];
  plan.agents.forEach((agent) => {
    if (agent.workspaceId && workspaces.has(agent.workspaceId)) {
      agentsByWorkspace.set(agent.workspaceId, [...(agentsByWorkspace.get(agent.workspaceId) ?? []), agent]);
    } else {
      orphans.push(agent);
    }
  });

  const seen = new Set<string>();
  const agentRow = (agent: Agent, depth: number, parent: number): TreeRow => ({
    type: "agent",
    id: agent.id,
    name: agent.name || agent.id.slice(0, 8),
    depth,
    parent,
    result: agent.result,
    reason: agent.reason,
    hours: agent.hours,
    pinned: false,
    kind: agent.status,
  });
  const visit = (ws: Workspace, depth: number, parent: number, rows: TreeRow[]) => {
    if (seen.has(ws.id)) return;
    seen.add(ws.id);
    const index = rows.length;
    rows.push({
      type: "workspace",
      id: ws.id,
      name: ws.name || ws.id,
      depth,
      parent,
      result: ws.result,
      reason: ws.reason,
      hours: ws.hours,
      pinned: ws.pinned,
      kind: ws.kind,
    });
    [...(children.get(ws.id) ?? [])].sort(byVerdictThenName).forEach((child) => visit(child, depth + 1, index, rows));
    [...(agentsByWorkspace.get(ws.id) ?? [])]
      .sort(byVerdictThenName)
      .forEach((agent) => rows.push(agentRow(agent, depth + 1, index)));
  };

  const projects: ProjectTree[] = [...roots.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, list]) => {
      const rows: TreeRow[] = [];
      [...list].sort(byVerdictThenName).forEach((ws) => visit(ws, 0, -1, rows));
      return { project, counts: countRows(rows), rows };
    });
  // Workspaces only reachable through a parent cycle.
  const stranded: TreeRow[] = [];
  plan.workspaces.filter((ws) => !seen.has(ws.id)).forEach((ws) => visit(ws, 0, -1, stranded));
  const extra: TreeRow[] = [...stranded, ...[...orphans].sort(byVerdictThenName).map((agent) => agentRow(agent, 0, -1))];
  if (extra.length > 0) projects.push({ project: ORPHAN_PROJECT, counts: countRows(extra), rows: extra });

  return {
    generatedAt: plan.generatedAt,
    thresholds: plan.thresholds,
    counts: countRows(projects.flatMap((project) => project.rows)),
    projects,
    actions: plan.actions,
  };
}
