import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { candidateWorkspace, decide, hasHumanMessage, isSeen, SEEN_KEY, type AgentLike, type TimelineLike } from "./decide";
import type { PaseoApi } from "./host-types";
import { dataDir } from "./paths";

/** Rows the hook reads: the turn that just ended holds the newest human message. */
const HOOK_ROWS = 50;
/** Rows per page when backfill walks an old timeline back to its start. */
const BACKFILL_PAGE_ROWS = 200;
const AGENT_PAGE = 100;

export type Outcome = "pinned" | "already-pinned" | "skipped";

export type ServiceDeps = {
  now?: () => Date;
  backfillPath?: string;
};

export function createService(deps: ServiceDeps = {}) {
  const now = deps.now ?? (() => new Date());
  const backfillPath = deps.backfillPath ?? join(dataDir(), "backfill.json");
  // One decision per workspace at a time, so two agents ending turns together cannot both pin it.
  const workspaceQueues = new Map<string, Promise<unknown>>();
  let backfill: Promise<void> | null = null;

  function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (workspaceQueues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    workspaceQueues.set(key, tail);
    // mutation-ignore: cleanup only bounds the map's size; no result depends on it
    void tail.then(() => {
      // mutation-ignore: cleanup only bounds the map's size; no result depends on it
      if (workspaceQueues.get(key) === tail) workspaceQueues.delete(key);
    });
    return run;
  }

  /**
   * The newest page; with `scanBack` it keeps reading older pages until a human message shows up
   * or the timeline starts, because the human message of an old session may lie far behind.
   */
  async function readItems(paseo: PaseoApi, agentId: string, rows: number, scanBack: boolean): Promise<TimelineLike[]> {
    const timeline = paseo.agents.ref(agentId).timeline;
    const itemsOf = (page: Awaited<ReturnType<typeof timeline.refetch>>) =>
      page.entries.map((entry) => entry.item as TimelineLike);
    let page = await timeline.refetch({ direction: "tail", limit: rows, projection: "projected", wholeTurns: true });
    let items = itemsOf(page);
    while (scanBack && !hasHumanMessage(items) && page.hasOlder && page.startCursor !== null) {
      page = await timeline.refetch({
        direction: "before",
        cursor: page.startCursor,
        limit: rows,
        projection: "projected",
        wholeTurns: true,
      });
      items = [...items, ...itemsOf(page)];
    }
    return items;
  }

  /** Reads the agent's recent rows and pins its workspace once if a human wrote to it. */
  function inspect(paseo: PaseoApi, agent: AgentLike & { id: string }, rows: number, scanBack = false): Promise<Outcome> {
    const workspaceId = candidateWorkspace(agent);
    if (workspaceId === null) return Promise.resolve("skipped");
    return serialized(workspaceId, async () => {
      const handle = paseo.workspaces.ref(workspaceId);
      const workspace = await handle.refresh();
      if (workspace === null) return "skipped";
      const state = { pinnedAt: workspace.pinnedAt, metadata: workspace.metadata };
      if (isSeen(state)) return "skipped";
      const items = await readItems(paseo, agent.id, rows, scanBack);
      const decision = decide({ agent, items, workspace: state });
      if (decision.action === "skip") return "skipped";
      // The marker goes first: if pinning fails, the next human message must not retry a pin the user may undo.
      await handle.setMetadata({ [SEEN_KEY]: now().toISOString() });
      if (!decision.pin) return "already-pinned";
      await handle.setPinned(true);
      return "pinned";
    });
  }

  async function runBackfill(paseo: PaseoApi): Promise<void> {
    if (existsSync(backfillPath)) return;
    const counts = { inspected: 0, pinned: 0, alreadyPinned: 0, failed: 0 };
    let cursor: string | undefined;
    for (;;) {
      const page = await paseo.agents.list({
        filter: { includeArchived: false, includeBackground: false },
        page: { limit: AGENT_PAGE, ...(cursor ? { cursor } : {}) },
      });
      for (const { agent } of page.entries) {
        counts.inspected += 1;
        try {
          const outcome = await inspect(
            paseo,
            { id: agent.id, background: agent.background === true, workspaceId: agent.workspaceId ?? null },
            BACKFILL_PAGE_ROWS,
            true,
          );
          if (outcome === "pinned") counts.pinned += 1;
          if (outcome === "already-pinned") counts.alreadyPinned += 1;
        } catch (error) {
          counts.failed += 1;
          console.error(`[auto-pin] backfill skipped agent ${agent.id}: ${String(error)}`); // mutation-ignore: log text is not behavior
        }
      }
      if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
      cursor = page.pageInfo.nextCursor;
    }
    // Not writing the file makes the next start sweep again, so a failed workspace is retried.
    if (counts.failed > 0) {
      console.error(`[auto-pin] backfill incomplete (${counts.failed} agent(s) failed), will run again on next start`); // mutation-ignore: log text is not behavior
      return;
    }
    await mkdir(dirname(backfillPath), { recursive: true });
    await writeFile(backfillPath, `${JSON.stringify({ completedAt: now().toISOString(), ...counts })}\n`);
    console.log(`[auto-pin] backfill done: ${counts.pinned} pinned, ${counts.alreadyPinned} already pinned, ${counts.inspected} agent(s) read`); // mutation-ignore: log text is not behavior
  }

  return {
    inspect,
    /** Called with the `paseo` of any hook; starts the one-time backfill the first time. */
    startBackfill(paseo: PaseoApi): Promise<void> {
      // mutation-ignore: the block only logs; swallowing the rejection is what the catch itself does
      backfill ??= runBackfill(paseo).catch((error) => {
        console.error(`[auto-pin] backfill failed, will retry on next start: ${String(error)}`); // mutation-ignore: log text is not behavior
      });
      return backfill;
    },
    onTurnEnded(paseo: PaseoApi, agent: AgentLike & { id: string }) {
      return inspect(paseo, agent, HOOK_ROWS);
    },
  };
}
