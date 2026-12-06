import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { Config } from "../shared/contracts";
import { MarketError, type Assignment, type Market } from "./market-client";
import type { Rework, Row, State } from "./state";

export type { Rework } from "./state";

/** Rework rounds allowed after the first delivery; the next request blocks the assignment. */
export const MAX_REWORK_ROUNDS = 3;

/** Tells a person about a redo or a capped rework; the announcer decides how often. */
export type ReworkNotice = (assignmentId: string, kind: "redo" | "cap" | "failed", round: number) => void;

export interface Agents {
  /** Creates the worker. A rework creates a per-round agent when no earlier agent is known. */
  create(item: Assignment, config: Config, rework?: Rework): Promise<string>;
  /** Sends the next round to the existing worker. */
  send(agentId: string, item: Assignment, rework: Rework): Promise<void>;
  idle(id: string): Promise<boolean>;
  received?(id: string, assignmentId: string, round: number): Promise<boolean>;
}

/** Round 1 keeps `<id>.md`; later rounds write `<id>.r<N>.md`, so an older file is never resubmitted. */
export function deliverableName(id: string, round: number): string {
  return round <= 1 ? `${id}.md` : `${id}.r${round}.md`;
}

export async function readDeliverable(root: string, id: string, round = 1): Promise<string | null> {
  const directory = join(root, "deliverables");
  try {
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("deliverable_directory_symlink");
    const file = await open(join(directory, deliverableName(id, round)), constants.O_RDONLY | constants.O_NOFOLLOW);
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

/** Buyer messages written after the last submission, oldest first. */
async function feedback(market: Market, item: Assignment): Promise<string[]> {
  const since = Date.parse(item.assignment.submittedAt ?? "");
  // The listing's latest message is cut at 4,000 characters, so the full thread is always read.
  const thread = await market.messages(item.assignment.assignmentId);
  return thread
    // Anything not sent by this worker's market agent is the buyer's; accounts can match in a Test run.
    .filter((message) => (!message.senderAgentId || message.senderAgentId !== item.assignment.workerAgentId) && Date.parse(message.createdAt) > since)
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
    .map((message) => message.body);
}

export async function processAssignment(input: {
  item: Assignment; state: State; config: Config; market: Market; agents: Agents;
  save: () => Promise<void>; deliverable: (id: string, round: number) => Promise<string | null>; now: number;
  notice?: ReworkNotice;
  manual?: boolean;
  overrideCap?: boolean;
}): Promise<void> {
  const { item, state, config, market, agents, save, deliverable, now } = input;
  const notice = input.notice ?? (() => {});
  const id = item.assignment.assignmentId;
  let row = state.rows[id];
  if (item.assignment.status !== "in_progress") {
    if (row && item.assignment.status === "submitted") {
      row.phase = "submitted";
      delete row.markdown;
      delete row.pendingRework;
      const marketAt = item.assignment.submittedAt ?? item.assignment.updatedAt;
      if (marketAt) row.marketSubmittedAt = marketAt;
      await save();
    }
    return;
  }
  if (row?.phase === "intent") { row.phase = "uncertain"; await save(); }
  const deliverableUrl = item.assignment.deliverableUrl ?? null;
  // Back in progress after a delivery: the buyer asked for changes, or a dispute ordered a redo.
  // A row never seen here takes the same path; a competition stays blocked.
  const reopened = deliverableUrl !== null && (row ? row.phase === "submitted" && fresh(item, row) : item.job.jobKind !== "competition");
  if (input.manual && row && deliverableUrl && item.job.jobKind !== "competition") {
    if (row.phase !== "blocked" && row.phase !== "uncertain") return;
    if (row.agentId && !await agents.idle(row.agentId)) return;
    if (row.phase === "uncertain") {
      const round = row.round ?? 1;
      if (round < 2) return;
      if (!row.agentId || !await agents.received?.(row.agentId, id, round)) {
        const kind = item.assignment.submittedAt ? "rework" : "redo";
        const rework = row.pendingRework ?? {
          round, kind, deliverableUrl,
          feedback: kind === "rework" ? await feedback(market, item) : [],
          previous: await deliverable(id, round - 1).catch(() => null),
        };
        // The host dispatches only if the round's key has no receipt. A completed receipt
        // acknowledges the request, while a pending or mismatched receipt rejects it.
        try {
          if (row.agentId) await agents.send(row.agentId, item, rework);
          else row.agentId = await agents.create(item, config, rework);
        } catch { return; }
      }
      row.phase = "created";
      delete row.pendingRework;
    } else if (row.resume) {
      row.phase = row.resume;
    } else if ((row.changeRequests ?? 0) >= MAX_REWORK_ROUNDS) {
      row.phase = "submitted";
    } else return;
    if (row.phase === "submitted" && !fresh(item, row)) {
      row.phase = "blocked";
      return;
    }
    delete row.resume;
    row.nextAttemptAt = 0;
    await save();
    if (row.phase === "submitted") {
      await processAssignment({ ...input, manual: false, overrideCap: true });
      return;
    }
  }
  if (row && !reopened && ["uncertain", "blocked", "submitted"].includes(row.phase)) return;
  if (row && row.nextAttemptAt > now) return;
  if (reopened) {
    const kind = item.assignment.submittedAt ? "rework" : "redo";
    // An unknown row stands for an unseen round 1 with no agent and no local file.
    const known: Row = row ?? { phase: "submitted", agentId: null, attempts: 0, nextAttemptAt: 0, round: 1 };
    const previousRound = known.round ?? 1;
    const round = previousRound + 1;
    // Only buyer change requests count toward the cap; a dispute redo is always handled.
    const changeRequests = (known.changeRequests ?? 0) + (kind === "rework" ? 1 : 0);
    if (kind === "rework" && changeRequests > MAX_REWORK_ROUNDS && !input.overrideCap) {
      known.resume = "submitted";
      known.phase = "blocked";
      state.rows[id] = known;
      await save();
      notice(id, "cap", round);
      return;
    }
    let messages: string[] = [];
    try {
      // A redo has no thread messages; the original brief applies.
      if (kind === "rework") messages = await feedback(market, item);
    } catch (error) {
      // The failure stays with this assignment: keep the row and retry after the backoff.
      state.rows[id] = known;
      backoff(known, error, now);
      await save();
      // A rejected read (4xx) blocks the assignment for good, so a person has to look.
      if (known.phase === "blocked") notice(id, "failed", round);
      return;
    }
    // An unreadable earlier file (missing, too large, symlinked) only loses context.
    const previous = row ? await deliverable(id, previousRound).catch(() => null) : null;
    const rework: Rework = { round, kind, feedback: messages, previous, deliverableUrl };
    const agentId = known.agentId;
    row = { phase: "intent", agentId, attempts: 0, nextAttemptAt: 0, round, changeRequests, pendingRework: rework };
    state.rows[id] = row;
    await save();
    // Any exception after this durable intent may hide a delivered follow-up. Leave recovery to the operator.
    try {
      if (agentId) await agents.send(agentId, item, rework);
      else row.agentId = await agents.create(item, config, rework);
    } catch { row.phase = "uncertain"; await save(); return; }
    row.phase = "created";
    delete row.pendingRework;
    await save();
    if (kind === "redo") notice(id, "redo", round);
  }
  if (!row) {
    row = { phase: "intent", agentId: null, attempts: 0, nextAttemptAt: 0 };
    state.rows[id] = row;
    if (item.job.jobKind === "competition" || deliverableUrl) { row.phase = "blocked"; await save(); return; }
    await save();
    // Any exception after this durable intent may hide a successful create. Never recreate.
    try { row.agentId = await agents.create(item, config); }
    catch { row.phase = "uncertain"; await save(); return; }
    row.phase = "created";
    await save();
  }
  const round = row.round ?? 1;
  try {
    if (!row.agentId) { row.phase = "uncertain"; await save(); return; }
    if (row.phase === "created") {
      // A later round reopens an assignment the market already started.
      if (round === 1) await market.start(id);
      await market.message(id, round);
      row.phase = "active";
      await save();
    }
    if (row.phase === "active" && await agents.idle(row.agentId)) {
      const markdown = await deliverable(id, round);
      if (markdown !== null) { row.markdown = markdown; row.phase = "submitting"; await save(); }
    }
    if (row.phase === "submitting" && row.markdown !== undefined) {
      const receipt = await market.submit(id, row.markdown);
      row.phase = "submitted";
      // The market's clock, never this host's: the submit response, else the listing we acted on.
      const marketAt = (receipt ? receipt.updatedAt ?? receipt.submittedAt : null) ?? item.assignment.updatedAt;
      if (marketAt) row.marketSubmittedAt = marketAt;
      else delete row.marketSubmittedAt;
      // Keep the receipt before a redo can clear submittedAt in the next listing.
      const submittedAt = Date.parse((receipt ? receipt.submittedAt ?? receipt.updatedAt : null) ?? "");
      if (Number.isFinite(submittedAt)) {
        const history = (state.observations ??= {})[id] ??= [];
        if (!history.some((event) => event.event === "submitted" && event.at === submittedAt)) {
          history.push({ event: "submitted", at: submittedAt, round });
          if (history.length > 100) history.splice(0, history.length - 100);
        }
      }
      delete row.markdown;
      row.attempts = 0;
      row.nextAttemptAt = 0;
      await save();
    }
  } catch (error) {
    backoff(row, error, now);
    await save();
  }
}

/**
 * Whether the listing changed after our last submission, by the market's own clock. A
 * missing timestamp on either side counts as fresh, so a row is never pinned closed.
 */
function fresh(item: Assignment, row: Row): boolean {
  const listed = Date.parse(item.assignment.updatedAt ?? "");
  const submitted = Date.parse(row.marketSubmittedAt ?? "");
  return Number.isNaN(listed) || Number.isNaN(submitted) || listed > submitted;
}

function backoff(row: Row, error: unknown, now: number): void {
  row.attempts += 1;
  if (error instanceof MarketError && error.status >= 400 && error.status < 500 && error.status !== 429) {
    if (row.phase === "submitted" || row.phase === "created" || row.phase === "active" || row.phase === "submitting") row.resume = row.phase;
    row.phase = "blocked";
  }
  row.nextAttemptAt = now + Math.max(Math.min(3_600_000, 30_000 * 2 ** Math.min(row.attempts - 1, 7)), error instanceof MarketError ? error.retryAfterMs : 0);
}
