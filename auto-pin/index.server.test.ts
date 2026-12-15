import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import contribute from "./index.server";
import { SEEN_KEY } from "./server/decide";

type Handler = (event: unknown, context: { paseo: unknown }) => Promise<void>;

function context() {
  const hooks = new Map<string, Handler>();
  const off = { before: vi.fn(), after: vi.fn() };
  const server = {
    addHook: (name: string, handler: Handler) => {
      hooks.set(name, handler);
      return name === "agent.turn.before" ? off.before : off.after;
    },
  };
  return { server, hooks, off };
}

function paseo(items: object[]) {
  const calls: string[] = [];
  const workspace = { pinnedAt: null, metadata: {} as Record<string, string> };
  return {
    calls,
    api: {
      workspaces: {
        ref: () => ({
          refresh: async () => workspace,
          setMetadata: async () => calls.push("metadata"),
          setPinned: async () => calls.push("pin"),
        }),
      },
      agents: {
        ref: () => ({ timeline: { refetch: async () => ({ entries: items.map((item) => ({ item })), hasOlder: false, startCursor: null }) } }),
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      },
    },
  };
}

describe("contribute", () => {
  // The backfill file lives under PASEO_HOME; never let a test touch the real one.
  beforeEach(() => {
    vi.stubEnv("PASEO_HOME", mkdtempSync(join(tmpdir(), "auto-pin-home-")));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("registers both turn hooks and removes them on cleanup", () => {
    const { server, hooks, off } = context();
    const cleanup = contribute(server as never);
    expect([...hooks.keys()].sort()).toEqual(["agent.turn.after", "agent.turn.before"]);
    cleanup();
    expect(off.before).toHaveBeenCalledOnce();
    expect(off.after).toHaveBeenCalledOnce();
  });

  it("pins the workspace of an agent whose turn ended after a human message", async () => {
    const { server, hooks } = context();
    contribute(server as never);
    const { api, calls } = paseo([{ type: "user_message", text: "hi" }]);
    const agent = { id: "a1", workspaceId: "w1", background: false };
    await hooks.get("agent.turn.after")!({ agent }, { paseo: api });
    expect(calls).toEqual(["metadata", "pin"]);
  });

  it("does not let a failing check escape the hook", async () => {
    const { server, hooks } = context();
    contribute(server as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { api } = paseo([]);
    (api.workspaces as { ref: unknown }).ref = () => ({ refresh: async () => { throw new Error("down"); } });
    const agent = { id: "a1", workspaceId: "w1", background: false };
    await expect(hooks.get("agent.turn.after")!({ agent }, { paseo: api })).resolves.toBeUndefined();
    error.mockRestore();
  });

  it("starts the backfill from a turn.before hook", async () => {
    const { server, hooks } = context();
    contribute(server as never);
    const { api } = paseo([]);
    const list = vi.spyOn(api.agents, "list");
    await hooks.get("agent.turn.before")!({}, { paseo: api });
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
  });
});

void SEEN_KEY;
