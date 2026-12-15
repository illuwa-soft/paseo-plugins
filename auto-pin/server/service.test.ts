import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { SEEN_KEY } from "./decide";
import type { PaseoApi } from "./host-types";
import { createService } from "./service";

function fakePaseo(options: { pinnedAt?: string | null; metadata?: Record<string, string>; items: object[] }) {
  const calls: string[] = [];
  const workspace = { pinnedAt: options.pinnedAt ?? null, metadata: options.metadata ?? {} };
  const paseo = {
    workspaces: {
      ref: () => ({
        refresh: async () => workspace,
        setMetadata: async (patch: Record<string, string>) => {
          calls.push(`metadata:${Object.keys(patch).join(",")}`);
        },
        setPinned: async (pinned: boolean) => {
          calls.push(`pin:${pinned}`);
        },
      }),
    },
    agents: {
      ref: () => ({ timeline: { refetch: async () => ({ entries: options.items.map((item) => ({ item })) }) } }),
      list: async () => ({ entries: [{ agent: { id: "a1", workspaceId: "w1", background: false } }], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  } as unknown as PaseoApi;
  return { paseo, calls };
}

const agent = { id: "a1", workspaceId: "w1", background: false };
const human = [{ type: "user_message", text: "hello" }];

describe("service", () => {
  it("writes the marker before pinning", async () => {
    const { paseo, calls } = fakePaseo({ items: human });
    const outcome = await createService().onTurnEnded(paseo, agent);
    expect(outcome).toBe("pinned");
    expect(calls).toEqual([`metadata:${SEEN_KEY}`, "pin:true"]);
  });

  it("touches nothing when the marker is there", async () => {
    const { paseo, calls } = fakePaseo({ items: human, metadata: { [SEEN_KEY]: "x" } });
    expect(await createService().onTurnEnded(paseo, agent)).toBe("skipped");
    expect(calls).toEqual([]);
  });

  it("backfills once and records completion", async () => {
    const dir = await mkdtemp(join(tmpdir(), "auto-pin-"));
    const backfillPath = join(dir, "backfill.json");
    const { paseo, calls } = fakePaseo({ items: human });
    await createService({ backfillPath }).startBackfill(paseo);
    expect(calls).toEqual([`metadata:${SEEN_KEY}`, "pin:true"]);
    expect(JSON.parse(await readFile(backfillPath, "utf8")).pinned).toBe(1);

    const second = fakePaseo({ items: human });
    await createService({ backfillPath }).startBackfill(second.paseo);
    expect(second.calls).toEqual([]);
  });
});
