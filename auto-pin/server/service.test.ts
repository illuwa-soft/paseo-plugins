import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { SEEN_KEY } from "./decide";
import type { PaseoApi } from "./host-types";
import { createService } from "./service";

type Item = { type: string; text?: string };
type WorkspaceState = { pinnedAt: string | null; metadata: Record<string, string> };
type ListedAgent = { id: string; workspaceId: string | undefined; background?: boolean };

/** `pages[0]` is the newest page; a `before` cursor `n` asks for `pages[n]`. */
function fake(options: {
  workspaces?: Record<string, WorkspaceState | null>;
  timelines?: Record<string, Item[][]>;
  agentPages?: ListedAgent[][];
  failRefresh?: string[];
  noCursor?: string[];
}) {
  const calls: string[] = [];
  const refetches: object[] = [];
  const refreshes: string[] = [];
  const listCalls: object[] = [];
  const workspaces = options.workspaces ?? { w1: { pinnedAt: null, metadata: {} } };
  const timelines = options.timelines ?? {};
  const agentPages = options.agentPages ?? [];
  const paseo = {
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => {
          refreshes.push(id);
          if (options.failRefresh?.includes(id)) throw new Error("boom");
          const current = workspaces[id];
          // A snapshot, like the daemon's: later writes do not show in it.
          const snapshot = current ? { pinnedAt: current.pinnedAt, metadata: { ...current.metadata } } : null;
          // The answer travels: another call can read the workspace before this one writes.
          await new Promise((resolve) => setTimeout(resolve, 1));
          return snapshot;
        },
        setMetadata: async (patch: Record<string, string>) => {
          calls.push(`metadata:${id}:${Object.keys(patch).join(",")}`);
          Object.assign(workspaces[id]!.metadata, patch);
        },
        setPinned: async (pinned: boolean) => {
          calls.push(`pin:${id}:${pinned}`);
          workspaces[id]!.pinnedAt = pinned ? "now" : null;
        },
      }),
    },
    agents: {
      ref: (agentId: string) => ({
        timeline: {
          refetch: async (args: { direction: string; cursor?: number }) => {
            refetches.push(args);
            const pages = timelines[agentId] ?? [[]];
            const index = args.direction === "before" ? args.cursor! : 0;
            return {
              entries: (pages[index] ?? []).map((item) => ({ item })),
              hasOlder: index + 1 < pages.length,
              // Paseo may hand back a cursor even when nothing is older; only hasOlder decides.
              startCursor: options.noCursor?.includes(agentId) ? null : index + 1,
            };
          },
        },
      }),
      list: async (args: { page: { cursor?: string } }) => {
        listCalls.push(args);
        const index = Number(args.page.cursor ?? 0);
        return {
          entries: (agentPages[index] ?? []).map((agent) => ({ agent })),
          pageInfo: { hasMore: index + 1 < agentPages.length, nextCursor: String(index + 1) },
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, calls, refetches, refreshes, listCalls, workspaces };
}

const agent = { id: "a1", workspaceId: "w1", background: false };
const human: Item[] = [{ type: "user_message", text: "hello" }];
const noise: Item[] = [{ type: "tool_call" }];

describe("onTurnEnded", () => {
  it("writes the marker before pinning and reads the tail page", async () => {
    const { paseo, calls, refetches } = fake({ timelines: { a1: [human] } });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("pinned");
    expect(calls).toEqual([`metadata:w1:${SEEN_KEY}`, "pin:w1:true"]);
    expect(refetches).toEqual([{ direction: "tail", limit: 50, projection: "projected", wholeTurns: true }]);
  });

  it("stores the time of the decision in the marker", async () => {
    const { paseo, workspaces } = fake({ timelines: { a1: [human] } });
    await createService({ now: () => new Date("2026-01-02T03:04:05.000Z") }).onTurnEnded(paseo, agent);
    expect(workspaces.w1?.metadata[SEEN_KEY]).toBe("2026-01-02T03:04:05.000Z");
  });

  it("marks without pinning a workspace that is already pinned", async () => {
    const { paseo, calls } = fake({
      workspaces: { w1: { pinnedAt: "earlier", metadata: {} } },
      timelines: { a1: [human] },
    });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("already-pinned");
    expect(calls).toEqual([`metadata:w1:${SEEN_KEY}`]);
  });

  it("touches nothing when the marker is there, and does not read the timeline", async () => {
    const { paseo, calls, refetches } = fake({
      workspaces: { w1: { pinnedAt: null, metadata: { [SEEN_KEY]: "x" } } },
      timelines: { a1: [human] },
    });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("skipped");
    expect(calls).toEqual([]);
    expect(refetches).toEqual([]);
  });

  it("skips an agent whose workspace is gone", async () => {
    const { paseo, calls, refetches } = fake({ workspaces: { w1: null }, timelines: { a1: [human] } });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("skipped");
    expect(calls).toEqual([]);
    expect(refetches).toEqual([]);
  });

  it("skips background agents and agents without a workspace before asking Paseo anything", async () => {
    const { paseo, calls, refetches, refreshes } = fake({ timelines: { a1: [human] } });
    const service = createService();
    expect(await service.onTurnEnded(paseo, { ...agent, background: true })).toBe("skipped");
    expect(await service.onTurnEnded(paseo, { ...agent, workspaceId: null })).toBe("skipped");
    expect(refreshes).toEqual([]);
    expect(calls).toEqual([]);
    expect(refetches).toEqual([]);
  });

  it("skips when the tail holds no human message and does not look further back", async () => {
    const { paseo, calls, refetches } = fake({ timelines: { a1: [noise, human] } });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("skipped");
    expect(calls).toEqual([]);
    expect(refetches).toHaveLength(1);
  });

  it("pins a workspace once when two agents end turns together", async () => {
    const { paseo, calls } = fake({ timelines: { a1: [human], a2: [human] } });
    const service = createService();
    const outcomes = await Promise.all([
      service.onTurnEnded(paseo, agent),
      service.onTurnEnded(paseo, { ...agent, id: "a2" }),
    ]);
    expect(outcomes).toEqual(["pinned", "skipped"]);
    expect(calls).toEqual([`metadata:w1:${SEEN_KEY}`, "pin:w1:true"]);
  });

  it("keeps serving a workspace after a failed decision", async () => {
    const { paseo } = fake({ timelines: { a1: [human] }, failRefresh: ["w1"] });
    const service = createService();
    await expect(service.onTurnEnded(paseo, agent)).rejects.toThrow("boom");
    await expect(service.onTurnEnded(paseo, agent)).rejects.toThrow("boom");
  });
});

describe("startBackfill", () => {
  async function backfillPath() {
    return join(await mkdtemp(join(tmpdir(), "auto-pin-")), "nested", "deeper", "backfill.json");
  }

  it("lists only unarchived, non-background agents, page by page, and records the counts", async () => {
    const path = await backfillPath();
    const { paseo, calls, listCalls, workspaces } = fake({
      workspaces: {
        w1: { pinnedAt: null, metadata: {} },
        w2: { pinnedAt: "earlier", metadata: {} },
        w3: { pinnedAt: null, metadata: {} },
      },
      timelines: { a1: [human], a2: [human], a3: [noise] },
      agentPages: [
        [{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: "w2" }],
        [{ id: "a3", workspaceId: "w3" }, { id: "a4", workspaceId: undefined }],
      ],
    });
    await createService({ backfillPath: path, now: () => new Date("2026-02-03T00:00:00.000Z") }).startBackfill(paseo);
    expect(listCalls).toEqual([
      { filter: { includeArchived: false, includeBackground: false }, page: { limit: 100 } },
      { filter: { includeArchived: false, includeBackground: false }, page: { limit: 100, cursor: "1" } },
    ]);
    expect(calls).toEqual([`metadata:w1:${SEEN_KEY}`, "pin:w1:true", `metadata:w2:${SEEN_KEY}`]);
    expect(workspaces.w3?.metadata).toEqual({});
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      completedAt: "2026-02-03T00:00:00.000Z",
      inspected: 4,
      pinned: 1,
      alreadyPinned: 1,
      failed: 0,
    });
  });

  it("writes backfill.json under the plugin data directory by default", async () => {
    const home = await mkdtemp(join(tmpdir(), "auto-pin-home-"));
    vi.stubEnv("PASEO_HOME", home);
    await createService().startBackfill(fake({ agentPages: [[]] }).paseo);
    vi.unstubAllEnvs();
    expect(JSON.parse(await readFile(join(home, "plugin-data", "auto-pin", "backfill.json"), "utf8")).inspected).toBe(0);
  });

  it("skips agents Paseo marks as background", async () => {
    const { paseo, calls } = fake({
      timelines: { a1: [human] },
      agentPages: [[{ id: "a1", workspaceId: "w1", background: true }]],
    });
    await createService({ backfillPath: await backfillPath() }).startBackfill(paseo);
    expect(calls).toEqual([]);
  });

  it("walks an old timeline back page by page until a human message turns up", async () => {
    const { paseo, calls, refetches } = fake({
      timelines: { a1: [noise, noise, human, [{ type: "user_message", text: "older" }]] },
      agentPages: [[{ id: "a1", workspaceId: "w1" }]],
    });
    await createService({ backfillPath: await backfillPath() }).startBackfill(paseo);
    expect(refetches).toEqual([
      { direction: "tail", limit: 200, projection: "projected", wholeTurns: true },
      { direction: "before", cursor: 1, limit: 200, projection: "projected", wholeTurns: true },
      { direction: "before", cursor: 2, limit: 200, projection: "projected", wholeTurns: true },
    ]);
    expect(calls).toEqual([`metadata:w1:${SEEN_KEY}`, "pin:w1:true"]);
  });

  it("stops at the start of the timeline when no human message exists", async () => {
    const { paseo, calls, refetches } = fake({
      timelines: { a1: [noise, noise] },
      agentPages: [[{ id: "a1", workspaceId: "w1" }]],
    });
    await createService({ backfillPath: await backfillPath() }).startBackfill(paseo);
    expect(refetches).toHaveLength(2);
    expect(calls).toEqual([]);
  });

  it("stops walking back when Paseo offers no cursor to continue from", async () => {
    const { paseo, calls, refetches } = fake({
      timelines: { a1: [noise, human] },
      agentPages: [[{ id: "a1", workspaceId: "w1" }]],
      noCursor: ["a1"],
    });
    await createService({ backfillPath: await backfillPath() }).startBackfill(paseo);
    expect(refetches).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("does not run again once it has completed", async () => {
    const path = await backfillPath();
    await createService({ backfillPath: path }).startBackfill(fake({ agentPages: [[]] }).paseo);
    const second = fake({ timelines: { a1: [human] }, agentPages: [[{ id: "a1", workspaceId: "w1" }]] });
    await createService({ backfillPath: path }).startBackfill(second.paseo);
    expect(second.listCalls).toEqual([]);
  });

  it("runs once per service even when hooks call it repeatedly", async () => {
    const { paseo, listCalls } = fake({ agentPages: [[]] });
    const service = createService({ backfillPath: await backfillPath() });
    await Promise.all([service.startBackfill(paseo), service.startBackfill(paseo)]);
    expect(listCalls).toHaveLength(1);
  });

  it("writes no completion file when an agent failed, so the next start retries it", async () => {
    const path = await backfillPath();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = fake({
      timelines: { a1: [human], a2: [human] },
      agentPages: [[{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: "w2" }]],
      workspaces: { w1: { pinnedAt: null, metadata: {} }, w2: { pinnedAt: null, metadata: {} } },
      failRefresh: ["w2"],
    });
    await createService({ backfillPath: path }).startBackfill(broken.paseo);
    expect(await readFile(path, "utf8").catch(() => null)).toBeNull();
    expect(broken.calls).toEqual([`metadata:w1:${SEEN_KEY}`, "pin:w1:true"]);

    const healthy = fake({
      timelines: { a1: [human], a2: [human] },
      agentPages: [[{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: "w2" }]],
      workspaces: { w1: { pinnedAt: "now", metadata: { [SEEN_KEY]: "x" } }, w2: { pinnedAt: null, metadata: {} } },
    });
    await createService({ backfillPath: path }).startBackfill(healthy.paseo);
    expect(healthy.calls).toEqual([`metadata:w2:${SEEN_KEY}`, "pin:w2:true"]);
    expect(JSON.parse(await readFile(path, "utf8")).failed).toBe(0);
    error.mockRestore();
  });

  it("writes no completion file when listing itself fails", async () => {
    const path = await backfillPath();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { paseo } = fake({});
    (paseo.agents as { list: unknown }).list = async () => {
      throw new Error("list down");
    };
    await createService({ backfillPath: path }).startBackfill(paseo);
    expect(await readFile(path, "utf8").catch(() => null)).toBeNull();
    error.mockRestore();
  });
});
