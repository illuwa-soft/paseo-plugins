import { describe, expect, it } from "vitest";
import { visibleRows } from "../client/filter";
import { hoursLeft } from "../client/badge";
import type { Explain } from "./planner";
import { buildPreview, ORPHAN_PROJECT } from "./tree";

const ws = (id: string, extra: Partial<Explain["workspaces"][number]> = {}): Explain["workspaces"][number] => ({
  id,
  name: id,
  project: "proj",
  parentWorkspaceId: null,
  kind: "worktree",
  pinned: false,
  background: false,
  result: "keep",
  reason: "ttl-not-reached",
  hours: 3,
  ...extra,
});

const plan: Explain = {
  generatedAt: "2026-12-07T04:30:00+00:00",
  selfId: null,
  thresholds: { aiIdleMinutes: 10, pinTtlHours: 24, resume: true, aiErrorHours: 24 },
  actions: [],
  agents: [
    { id: "a1", name: "bot", workspaceId: "child", status: "idle", result: "archive", reason: "unpinned-idle-24h", hours: 30 },
    { id: "a2", name: "lost", workspaceId: "gone", status: "idle", result: "keep", reason: "waiting-human", hours: 1 },
  ],
  workspaces: [
    ws("parent", { reason: "child-kept", hours: 40 }),
    ws("child", { parentWorkspaceId: "parent", result: "archive", reason: "unpinned-empty-24h", hours: 30 }),
    ws("pin", { project: "other", pinned: true, reason: "pinned" }),
  ],
};

describe("buildPreview", () => {
  const preview = buildPreview(plan);
  it("nests children and agents under their workspace", () => {
    const proj = preview.projects.find((p) => p.project === "proj")!;
    expect(proj.rows.map((r) => [r.id, r.depth, r.parent])).toEqual([
      ["parent", 0, -1],
      ["child", 1, 0],
      ["a1", 2, 1],
    ]);
    expect(proj.counts).toMatchObject({ workspacesArchive: 1, workspacesKeep: 1, agentsArchive: 1 });
  });
  it("puts agents of unlisted workspaces in their own group", () => {
    expect(preview.projects.at(-1)?.project).toBe(ORPHAN_PROJECT);
    expect(preview.counts).toMatchObject({ agentsArchive: 1, agentsKeep: 1, workspacesArchive: 1, workspacesKeep: 2, pinned: 1 });
  });
  it("keeps ancestors as context when filtering", () => {
    const proj = preview.projects.find((p) => p.project === "proj")!;
    expect(visibleRows(proj.rows, "archive").map((r) => [r.row.id, r.context])).toEqual([
      ["parent", true],
      ["child", false],
      ["a1", false],
    ]);
    expect(visibleRows(proj.rows, "keep").map((r) => r.row.id)).toEqual(["parent"]);
  });
  it("forecasts hours left only for unpinned workspaces under the TTL", () => {
    const now = new Date("2026-12-07T05:30:00Z").getTime();
    const twoPreview = buildPreview({ ...plan, workspaces: [...plan.workspaces, ws("young", { hours: 3 })] });
    expect(hoursLeft(twoPreview, "young", now)).toBeCloseTo(20);
    expect(hoursLeft(twoPreview, "pin", now)).toBeNull();
    expect(hoursLeft(twoPreview, "parent", now)).toBeNull();
  });
});
