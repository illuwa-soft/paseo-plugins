import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../shared/settings";
import type { Explain } from "./planner";
import { createService } from "./service";

const explain: Explain = {
  generatedAt: "2026-12-07T04:30:00+00:00",
  selfId: null,
  thresholds: { aiIdleMinutes: 10, pinTtlHours: 24, resume: true },
  actions: [{ action: "archive", id: "a1", reason: "ai-idle-10m", name: "bot" }],
  agents: [{ id: "a1", name: "bot", workspaceId: null, status: "idle", result: "archive", reason: "ai-idle-10m", hours: 2 }],
  workspaces: [],
};

async function setup(mode: "preview" | "execute", locked = false) {
  const dir = await mkdtemp(join(tmpdir(), "sc-svc-"));
  const execute = vi.fn(async (actions: readonly Explain["actions"][number][]) => actions.map((a) => ({ ...a, ok: true })));
  const release = vi.fn(async () => undefined);
  const service = createService({
    readSettings: async () => ({ ...DEFAULT_SETTINGS, mode }),
    plan: async () => explain,
    execute,
    lock: async () => (locked ? null : release),
    historyPath: join(dir, "history.jsonl"),
    stateDir: join(dir, "state"),
  });
  return { service, execute, release };
}

describe("service.run", () => {
  it("records the plan and executes nothing in preview mode", async () => {
    const { service, execute, release } = await setup("preview");
    const entry = await service.run("schedule");
    expect(execute).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(entry).toMatchObject({ mode: "preview", outcome: "ok", actions: [{ id: "a1", ok: null }] });
    expect((await service.history(5)).map((e) => e.id)).toEqual([entry.id]);
  });
  it("executes in execute mode", async () => {
    const { service, execute } = await setup("execute");
    const entry = await service.run("manual");
    expect(execute).toHaveBeenCalledOnce();
    expect(entry).toMatchObject({ outcome: "ok", actions: [{ id: "a1", ok: true }] });
  });
  it("skips while another run holds the lock", async () => {
    const { service, execute } = await setup("execute", true);
    const entry = await service.run("schedule");
    expect(entry.outcome).toBe("locked");
    expect(execute).not.toHaveBeenCalled();
  });
});
