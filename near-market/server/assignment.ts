import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { Config } from "../shared/contracts";
import { MarketError, type Assignment, type Market } from "./market-client";
import type { State } from "./state";

export interface Agents {
  create(item: Assignment, config: Config): Promise<string>;
  idle(id: string): Promise<boolean>;
}
export async function readDeliverable(root: string, id: string): Promise<string | null> {
  const directory = join(root, "deliverables");
  try {
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("deliverable_directory_symlink");
    const file = await open(join(directory, `${id}.md`), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > 256 * 1024) throw new Error("deliverable_size");
      const markdown = await file.readFile("utf8");
      if (Buffer.byteLength(markdown) > 256 * 1024 || !markdown.trim()) throw new Error("deliverable_size");
      return markdown;
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

export async function processAssignment(input: {
  item: Assignment; state: State; config: Config; market: Market; agents: Agents;
  save: () => Promise<void>; deliverable: (id: string) => Promise<string | null>; now: number;
}): Promise<void> {
  const { item, state, config, market, agents, save, deliverable, now } = input;
  const id = item.assignment.assignmentId;
  let row = state.rows[id];
  if (item.assignment.status !== "in_progress") {
    if (row && item.assignment.status === "submitted") { row.phase = "submitted"; delete row.markdown; await save(); }
    return;
  }
  if (row?.phase === "intent") { row.phase = "uncertain"; await save(); }
  if (row && ["uncertain", "blocked", "submitted"].includes(row.phase)) return;
  if (row && row.nextAttemptAt > now) return;
  if (!row) {
    row = { phase: "intent", agentId: null, attempts: 0, nextAttemptAt: 0 };
    state.rows[id] = row;
    if (item.job.jobKind === "competition" || item.assignment.deliverableUrl) { row.phase = "blocked"; await save(); return; }
    await save();
    // Any exception after this durable intent may hide a successful create. Never recreate.
    try { row.agentId = await agents.create(item, config); }
    catch { row.phase = "uncertain"; await save(); return; }
    row.phase = "created";
    await save();
  }
  try {
    if (!row.agentId) { row.phase = "uncertain"; await save(); return; }
    if (row.phase === "created") {
      await market.start(id);
      await market.message(id);
      row.phase = "active";
      await save();
    }
    if (row.phase === "active" && await agents.idle(row.agentId)) {
      const markdown = await deliverable(id);
      if (markdown !== null) { row.markdown = markdown; row.phase = "submitting"; await save(); }
    }
    if (row.phase === "submitting" && row.markdown !== undefined) {
      await market.submit(id, row.markdown);
      row.phase = "submitted";
      delete row.markdown;
      row.attempts = 0;
      row.nextAttemptAt = 0;
      await save();
    }
  } catch (error) {
    row.attempts += 1;
    if (error instanceof MarketError && error.status >= 400 && error.status < 500 && error.status !== 429) row.phase = "blocked";
    row.nextAttemptAt = now + Math.max(Math.min(3_600_000, 30_000 * 2 ** Math.min(row.attempts - 1, 7)), error instanceof MarketError ? error.retryAfterMs : 0);
    await save();
  }
}
