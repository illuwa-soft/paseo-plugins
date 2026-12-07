import type { Config } from "../shared/contracts";
import { processAssignment, type Agents, type ReworkNotice } from "./assignment";
import type { Market } from "./market-client";
import { ModelUnavailable } from "./agent";
import { TokenInvalid } from "./market-client";
import type { State } from "./state";

type DeliveryRecord = NonNullable<State["deliveries"]>[number];

/** One verified webhook delivery. Only identifiers are kept; the payload's brief is never trusted. */
export interface Delivery {
  id: string;
  event: string;
  assignmentId: string | null;
}

export interface Worker {
  market: Market;
  agents: Agents;
  config: Config;
  deliverable(id: string, round: number): Promise<string | null>;
}

export interface DeliveryContext {
  state: State;
  save(): Promise<void>;
  now: number;
  /** Whether the polling tick runs, so a hire it can finish later may be accepted now. */
  pollingEnabled: boolean;
  /** Opens the market and host connections; called only when an event needs them. */
  open(): Promise<Worker>;
  /** Announces a redo or a capped rework found while processing a hire. */
  notice?: ReworkNotice;
}

/**
 * - duplicate: the id was already recorded.
 * - done: handled, or recorded only. wake asks the caller to run the polling tick now.
 * - pending: accepted and recorded; polling finishes the hire.
 * - attention: recorded in a state no redelivery can change; the user has to look.
 */
export type DeliveryResult =
  | { kind: "duplicate" | "pending" }
  | { kind: "done"; wake?: true }
  | { kind: "attention"; assignmentId: string; phase: string };

export const MAX_DELIVERIES = 500;

/** A state action that starts after the poller stopped is refused, so nothing writes state once stop() has resolved. */
export class PollerStopped extends Error {
  constructor() { super("poller_stopped"); }
}

export class HostUnavailable extends Error {
  constructor() { super("host_unavailable"); }
}

export class DeliveryFailed extends Error {
  constructor(reason: string) { super(`delivery_failed:${reason}`); }
}

// A hire counts as handled once its agent exists and the assignment was started.
const handledPhases = new Set(["active", "submitting", "submitted"]);
// Phases processAssignment never leaves on its own, so a marketplace retry cannot change them.
const terminalPhases = new Set(["blocked", "uncertain"]);

function deferrable(error: unknown): boolean {
  return error instanceof HostUnavailable || error instanceof ModelUnavailable || error instanceof TokenInvalid;
}

async function record(context: DeliveryContext, delivery: Delivery, pending: boolean): Promise<void> {
  const entry: DeliveryRecord = { id: delivery.id, event: delivery.event, assignmentId: delivery.assignmentId, at: context.now };
  if (pending) entry.pending = true;
  context.state.deliveries = [...(context.state.deliveries ?? []), entry].slice(-MAX_DELIVERIES);
  await context.save();
}

/**
 * Applies one delivery under the caller's state lock. The answer follows what a
 * marketplace retry could still change: a transient failure throws (5xx) and
 * leaves the id unrecorded, while a terminal state or a hire that polling will
 * finish is recorded and answered 2xx, so retries do not count toward the
 * marketplace's ten-failure webhook shutoff.
 */
export async function deliverEvent(context: DeliveryContext, delivery: Delivery): Promise<DeliveryResult> {
  const { state } = context;
  if (state.deliveries?.some((entry) => entry.id === delivery.id)) return { kind: "duplicate" };
  if (delivery.event === "hire.created") {
    const assignmentId = delivery.assignmentId;
    if (!assignmentId) throw new DeliveryFailed("assignment_id_missing");
    let worker: Worker;
    try { worker = await context.open(); }
    catch (error) {
      // No host yet, or a model or token setting a person has to fix: redelivery cannot help, and the
      // polling tick processes every in-progress assignment once the cause is gone, so the hire is kept.
      if (context.pollingEnabled && deferrable(error)) { await record(context, delivery, true); return { kind: "pending" }; }
      throw error;
    }
    // The webhook body is a hint only: the assignment is read back from REST.
    const item = (await worker.market.assignments()).find((entry) => entry.assignment.assignmentId === assignmentId);
    if (!item) throw new DeliveryFailed("assignment_not_found");
    await processAssignment({ item, state, config: worker.config, market: worker.market, agents: worker.agents, save: context.save, deliverable: worker.deliverable, now: context.now, ...(context.notice ? { notice: context.notice } : {}) });
    const row = state.rows[assignmentId];
    if (item.assignment.status !== "in_progress") {
      if (row?.phase !== "submitted") { await record(context, delivery, false); return { kind: "attention", assignmentId, phase: `status:${item.assignment.status}` }; }
    } else if (row && terminalPhases.has(row.phase)) {
      await record(context, delivery, false);
      return { kind: "attention", assignmentId, phase: row.phase };
    } else if (!(row && handledPhases.has(row.phase))) {
      // A start or message failure left the row in backoff; polling retries it.
      if (!context.pollingEnabled) throw new DeliveryFailed(row?.phase ?? "not_started");
      await record(context, delivery, true);
      return { kind: "pending" };
    }
  }
  // A change request, or a message on an assignment this worker holds, may reopen it. The payload is
  // only a hint: the assignment is re-read from REST and processAssignment decides on rework.
  const known = delivery.assignmentId !== null && state.rows[delivery.assignmentId] !== undefined;
  const reopens = delivery.event === "hire.changes_requested" || (delivery.event === "message.created" && known);
  if (reopens && !context.pollingEnabled && delivery.assignmentId) {
    // Webhook-only: no tick would pick this up, so handle it now under the caller's lock. A failure
    // throws before the id is recorded, so the market redelivers it.
    const worker = await context.open();
    const item = (await worker.market.assignments()).find((entry) => entry.assignment.assignmentId === delivery.assignmentId);
    if (!item) throw new DeliveryFailed("assignment_not_found");
    const before = state.rows[delivery.assignmentId];
    const beforeRound = before?.round ?? 1;
    const beforeAttempts = before?.attempts ?? 0;
    await processAssignment({ item, state, config: worker.config, market: worker.market, agents: worker.agents, save: context.save, deliverable: worker.deliverable, now: context.now, ...(context.notice ? { notice: context.notice } : {}) });
    const row = state.rows[delivery.assignmentId];
    // processAssignment absorbs a transient failure into a backoff, and nothing else retries with
    // polling off, so leave the id unrecorded and let the market redeliver. A blocked row is final.
    if (row && row.phase !== "blocked" && row.attempts > beforeAttempts) throw new DeliveryFailed("backoff");
    // A change request the listing does not show yet would be lost; a plain message is not retried,
    // or chatter after a submission would count toward the market's webhook shutoff.
    if (delivery.event === "hire.changes_requested" && (!row || (row.phase === "submitted" && (row.round ?? 1) === beforeRound))) throw new DeliveryFailed("not_reopened");
    await record(context, delivery, false);
    return { kind: "done" };
  }
  await record(context, delivery, false);
  if (reopens) return { kind: "done", wake: true };
  return { kind: "done" };
}

/**
 * Clears pending marks whose hire polling has moved past creation, or that the
 * market no longer lists in progress. Returns the hires it settled into a
 * terminal phase, which the caller announces like a webhook terminal state.
 */
export function settlePending(state: State, inProgress: ReadonlySet<string>): { changed: boolean; terminal: { assignmentId: string; phase: string }[] } {
  let changed = false;
  const terminal: { assignmentId: string; phase: string }[] = [];
  for (const entry of state.deliveries ?? []) {
    if (!entry.pending) continue;
    const row = entry.assignmentId ? state.rows[entry.assignmentId] : undefined;
    if (!entry.assignmentId || !inProgress.has(entry.assignmentId) || (row && row.phase !== "intent" && row.phase !== "created")) {
      delete entry.pending;
      changed = true;
      if (entry.assignmentId && row && terminalPhases.has(row.phase)) terminal.push({ assignmentId: entry.assignmentId, phase: row.phase });
    }
  }
  return { changed, terminal };
}

/** The oldest pending mark's time, or null when nothing waits on polling. */
export function oldestPending(state: State): number | null {
  const times = (state.deliveries ?? []).filter((entry) => entry.pending).map((entry) => entry.at);
  return times.length ? Math.min(...times) : null;
}
