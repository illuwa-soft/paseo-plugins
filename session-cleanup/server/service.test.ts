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
  thresholds: { aiIdleMinutes: 10, pinTtlHours: 24, resume: true, aiErrorHours: 24 },
  actions: [{ action: "archive", id: "a1", reason: "ai-idle-10m", name: "bot" }],
  agents: [{ id: "a1", name: "bot", workspaceId: null, status: "idle", result: "archive", reason: "ai-idle-10m", hours: 2 }],
  workspaces: [],
};

async function setup(mode: "preview" | "execute", locked = false) {
  const dir = await mkdtemp(join(tmpdir(), "sc-svc-"));
  const execute = vi.fn(async (actions: readonly Explain["actions"][number][]) => actions.map((a) => ({ ...a, ok: true })));
  const release = vi.fn(async () => undefined);
  const lock = vi.fn(async () => (locked ? null : release));
  const service = createService({
    readSettings: async () => ({ ...DEFAULT_SETTINGS, mode }),
    plan: async () => explain,
    execute,
    lock,
    historyPath: join(dir, "history.jsonl"),
    stateDir: join(dir, "state"),
  });
  return { service, execute, release, lock };
}

describe("service.run", () => {
  it("records the plan and executes nothing in preview mode", async () => {
    const { service, execute, lock } = await setup("preview");
    const entry = await service.run("schedule");
    expect(execute).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(entry).toMatchObject({ mode: "preview", outcome: "ok", actions: [{ id: "a1", ok: null }] });
    expect((await service.history(5)).map((e) => e.id)).toEqual([entry.id]);
  });
  it("executes in execute mode", async () => {
    const { service, execute } = await setup("execute");
    const entry = await service.run("manual");
    expect(execute).toHaveBeenCalledOnce();
    expect(entry).toMatchObject({ outcome: "ok", actions: [{ id: "a1", ok: true }] });
  });
  it("plans in preview mode even while run.sh holds the lock", async () => {
    const { service, lock } = await setup("preview", true);
    const entry = await service.run("schedule");
    expect(lock).not.toHaveBeenCalled();
    expect(entry.outcome).toBe("ok");
  });
  it("skips while another run holds the lock", async () => {
    const { service, execute } = await setup("execute", true);
    const entry = await service.run("schedule");
    expect(entry.outcome).toBe("locked");
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("service robustness", () => {
  it("falls back to preview defaults and still records history when settings cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-svc-"));
    const execute = vi.fn();
    const service = createService({
      readSettings: async () => {
        throw new Error("settings document unreadable");
      },
      plan: async () => explain,
      execute,
      lock: async () => async () => undefined,
      historyPath: join(dir, "history.jsonl"),
      stateDir: join(dir, "state"),
    });
    const entry = await service.run("schedule");
    expect(entry).toMatchObject({ mode: "preview", outcome: "ok" });
    expect(execute).not.toHaveBeenCalled();
    expect((await service.history(5)).map((e) => e.id)).toEqual([entry.id]);
    expect((await service.settings()).mode).toBe("preview");
  });

  it("does not cache a preview that started before an execute run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sc-svc-"));
    const after: Explain = { ...explain, actions: [], agents: [] };
    let finishSlow: (value: Explain) => void = () => undefined;
    let calls = 0;
    const plan = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Promise<Explain>((resolve) => (finishSlow = resolve));
      return calls === 2 ? explain : after;
    });
    const service = createService({
      readSettings: async () => ({ ...DEFAULT_SETTINGS, mode: "execute" }),
      plan,
      execute: async (actions) => actions.map((a) => ({ ...a, ok: true })),
      lock: async () => async () => undefined,
      historyPath: join(dir, "history.jsonl"),
      stateDir: join(dir, "state"),
    });
    const stale = service.preview(true);
    await service.run("manual");
    finishSlow(explain);
    expect((await stale).counts.agentsArchive).toBe(1);
    // The pre-run plan was not cached: the next cached read plans again and sees the new world.
    expect((await service.preview(false)).counts.agentsArchive).toBe(0);
    expect(plan).toHaveBeenCalledTimes(3);
  });
});

