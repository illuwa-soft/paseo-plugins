import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { decide, SEEN_KEY, worthInspecting, type AgentLike, type TimelineLike } from "./decide";
import type { PaseoApi } from "./host-types";
import { dataDir } from "./paths";

/** Rows read per agent. The latest rows hold the newest human message; backfill reads more. */
const HOOK_ROWS = 50;
const BACKFILL_ROWS = 500;
const AGENT_PAGE = 100;

export type Outcome = "pinned" | "marked" | "skipped";

export type ServiceDeps = {
  now?: () => Date;
  backfillPath?: string;
};

export function createService(deps: ServiceDeps = {}) {
  const now = deps.now ?? (() => new Date());
  const backfillPath = deps.backfillPath ?? join(dataDir(), "backfill.json");
  // One decision per workspace at a time, so two agents ending turns together cannot both pin it.
  const chains = new Map<string, Promise<unknown>>();
  let backfill: Promise<void> | null = null;

  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (chains.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    chains.set(key, tail);
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    return run;
  }

  /** Reads the agent's recent rows and pins its workspace once if a human wrote to it. */
  function inspect(paseo: PaseoApi, agent: AgentLike & { id: string }, rows: number): Promise<Outcome> {
    const workspaceId = agent.workspaceId;
    if (workspaceId === null || agent.background) return Promise.resolve("skipped");
    return serialized(workspaceId, async () => {
      const handle = paseo.workspaces.ref(workspaceId);
      const workspace = await handle.refresh();
      if (workspace === null) return "skipped";
      const state = { pinnedAt: workspace.pinnedAt, metadata: workspace.metadata };
      if (!worthInspecting(agent, state)) return "skipped";
      const page = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", limit: rows, projection: "projected", wholeTurns: true });
      const items: TimelineLike[] = page.entries.map((entry) => entry.item as TimelineLike);
      const decision = decide({ agent, items, workspace: state });
      if (decision.action === "skip") return "skipped";
      // The marker goes first: if pinning fails, the next human message must not retry a pin the user may undo.
      await handle.setMetadata({ [SEEN_KEY]: now().toISOString() });
      if (!decision.pin) return "marked";
      await handle.setPinned(true);
      return "pinned";
    });
  }

  async function backfillDone(): Promise<boolean> {
    const text = await readFile(backfillPath, "utf8").catch(() => "");
    return text.trim() !== "";
  }

  async function runBackfill(paseo: PaseoApi): Promise<void> {
    if (await backfillDone()) return;
    const counts = { inspected: 0, pinned: 0, marked: 0, failed: 0 };
    let cursor: string | undefined;
    for (;;) {
      const page = await paseo.agents.list({ page: { limit: AGENT_PAGE, ...(cursor ? { cursor } : {}) } });
      for (const { agent } of page.entries) {
        if (!agent.workspaceId) continue;
        counts.inspected += 1;
        try {
          const outcome = await inspect(paseo, { id: agent.id, background: agent.background === true, workspaceId: agent.workspaceId }, BACKFILL_ROWS);
          if (outcome === "pinned") counts.pinned += 1;
          if (outcome === "marked") counts.marked += 1;
        } catch (error) {
          counts.failed += 1;
          console.error(`[auto-pin] backfill skipped agent ${agent.id}: ${String(error)}`);
        }
      }
      if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
      cursor = page.pageInfo.nextCursor;
    }
    await mkdir(dirname(backfillPath), { recursive: true });
    await writeFile(backfillPath, `${JSON.stringify({ completedAt: now().toISOString(), ...counts })}\n`);
    console.log(`[auto-pin] backfill done: ${counts.pinned} pinned, ${counts.marked} already pinned, ${counts.failed} failed, ${counts.inspected} agent(s) read`);
  }

  return {
    inspect,
    /** Called with the `paseo` of any hook; starts the one-time backfill the first time. */
    startBackfill(paseo: PaseoApi): Promise<void> {
      backfill ??= runBackfill(paseo).catch((error) => {
        console.error(`[auto-pin] backfill failed, will retry on next start: ${String(error)}`);
      });
      return backfill;
    },
    onTurnEnded(paseo: PaseoApi, agent: AgentLike & { id: string }) {
      return inspect(paseo, agent, HOOK_ROWS);
    },
  };
}
