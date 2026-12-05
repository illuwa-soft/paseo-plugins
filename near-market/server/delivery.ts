import type { Config } from "../shared/contracts";
import { processAssignment, type Agents } from "./assignment";
import type { Market } from "./market-client";
import type { State } from "./state";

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
  deliverable(id: string): Promise<string | null>;
}

export interface DeliveryContext {
  state: State;
  save(): Promise<void>;
  now: number;
  /** Opens the market and host connections; called only when an event needs them. */
  open(): Promise<Worker>;
}

export const MAX_DELIVERIES = 500;

export class HostUnavailable extends Error {
  constructor() { super("host_unavailable"); }
}

export class DeliveryFailed extends Error {
  constructor(reason: string) { super(`delivery_failed:${reason}`); }
}

// A hire counts as handled once its agent exists and the assignment was started.
const handledPhases = new Set(["active", "submitting", "submitted"]);

/**
 * Applies one delivery under the caller's state lock. A delivery id is recorded
 * only after the event is handled, so a failed hire.created stays retryable by
 * the marketplace while a duplicate is acknowledged without side effects.
 */
export async function deliverEvent(context: DeliveryContext, delivery: Delivery): Promise<"duplicate" | "done"> {
  const { state } = context;
  if (state.deliveries?.some((entry) => entry.id === delivery.id)) return "duplicate";
  if (delivery.event === "hire.created") {
    if (!delivery.assignmentId) throw new DeliveryFailed("assignment_id_missing");
    const worker = await context.open();
    // The webhook body is a hint only: the assignment is read back from REST.
    const item = (await worker.market.assignments()).find((entry) => entry.assignment.assignmentId === delivery.assignmentId);
    if (!item) throw new DeliveryFailed("assignment_not_found");
    await processAssignment({ item, state, config: worker.config, market: worker.market, agents: worker.agents, save: context.save, deliverable: worker.deliverable, now: context.now });
    const row = state.rows[delivery.assignmentId];
    if (item.assignment.status === "in_progress" && !(row && handledPhases.has(row.phase))) throw new DeliveryFailed(row?.phase ?? "not_started");
  }
  // hire.changes_requested and every other event are only recorded for now (map #37, Not yet specified).
  const deliveries = [...(state.deliveries ?? []), { id: delivery.id, event: delivery.event, assignmentId: delivery.assignmentId, at: context.now }];
  state.deliveries = deliveries.slice(-MAX_DELIVERIES);
  await context.save();
  return "done";
}
