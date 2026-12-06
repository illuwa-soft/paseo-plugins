import { expect, it, vi } from "vitest";
import { DeliveryFailed, deliverEvent, MAX_DELIVERIES } from "./delivery";
import { MarketError } from "./market-client";
import type { State } from "./state";
import { configSchema } from "../shared/contracts";
import type { Assignment, Market } from "./market-client";

it("keeps only the newest delivery ids within the cap", async () => {
  const state: State = { version: 1, account: "test", rows: {} };
  const open = vi.fn();
  for (let index = 0; index < MAX_DELIVERIES + 5; index += 1) {
    await deliverEvent({ state, save: async () => {}, now: index, pollingEnabled: true, open }, { id: `d-${index}`, event: "message.created", assignmentId: null });
  }
  expect(state.deliveries).toHaveLength(MAX_DELIVERIES);
  expect(state.deliveries?.[0]?.id).toBe("d-5");
  expect(await deliverEvent({ state, save: async () => {}, now: 0, pollingEnabled: true, open }, { id: `d-${MAX_DELIVERIES + 4}`, event: "message.created", assignmentId: null })).toEqual({ kind: "duplicate" });
  expect(open).not.toHaveBeenCalled();
});

it("wakes polling for a change request and for a message on a known assignment only", async () => {
  const state: State = { version: 1, account: "test", rows: { known: { phase: "submitted", agentId: "a", attempts: 0, nextAttemptAt: 0 } } };
  const context = { state, save: async () => {}, now: 0, pollingEnabled: true, open: vi.fn() };
  expect(await deliverEvent(context, { id: "c-1", event: "hire.changes_requested", assignmentId: "known" })).toEqual({ kind: "done", wake: true });
  expect(await deliverEvent(context, { id: "m-1", event: "message.created", assignmentId: "known" })).toEqual({ kind: "done", wake: true });
  expect(await deliverEvent(context, { id: "m-2", event: "message.created", assignmentId: "other" })).toEqual({ kind: "done" });
  expect(context.open).not.toHaveBeenCalled();
});

it("processes a change request right away under the same save path when polling is off", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const item: Assignment = { assignment: { assignmentId: id, status: "in_progress", deliverableUrl: "https://market.test/d/1", submittedAt: "2026-12-01T00:00:00Z", workerAgentId: "worker-agent", updatedAt: "2026-12-02T00:00:00Z" }, job: { title: "Draft", description: "brief", jobKind: "first_hire" } };
  const state: State = { version: 1, account: "test", rows: { [id]: { phase: "submitted", agentId: "agent-1", attempts: 0, nextAttemptAt: 0 } } };
  const market: Market = { assignments: vi.fn(async () => [item]), start: vi.fn(async () => {}), message: vi.fn(async () => {}), messages: vi.fn(async () => [{ senderAgentId: null, body: "fix it", createdAt: "2026-12-02T00:00:00Z" }]), submit: vi.fn(async () => {}) };
  const agents = { create: vi.fn(async () => "new"), send: vi.fn(async () => {}), idle: vi.fn(async () => false) };
  const save = vi.fn(async () => {});
  const open = vi.fn(async () => ({ market, agents, config: configSchema.parse({}), deliverable: async () => null }));
  const context = { state, save, now: 0, pollingEnabled: false, open };
  expect(await deliverEvent(context, { id: "c-1", event: "hire.changes_requested", assignmentId: id })).toEqual({ kind: "done" });
  expect(agents.send).toHaveBeenCalledWith("agent-1", item, expect.objectContaining({ round: 2, kind: "rework", feedback: ["fix it"] }));
  expect(state.rows[id]).toMatchObject({ phase: "active", round: 2 });
  expect(state.deliveries?.map((entry) => entry.id)).toEqual(["c-1"]);
  expect(save).toHaveBeenCalled();
  // A message on a known row is re-read too; an unknown row is only recorded.
  expect(await deliverEvent(context, { id: "m-1", event: "message.created", assignmentId: id })).toEqual({ kind: "done" });
  expect(open).toHaveBeenCalledTimes(2);
  expect(await deliverEvent(context, { id: "m-2", event: "message.created", assignmentId: "other" })).toEqual({ kind: "done" });
  expect(open).toHaveBeenCalledTimes(2);
});

function webhookOnly(item: Assignment) {
  const id = item.assignment.assignmentId;
  const state: State = { version: 1, account: "test", rows: { [id]: { phase: "submitted", agentId: "agent-1", attempts: 0, nextAttemptAt: 0, marketSubmittedAt: "2026-12-01T00:00:00Z" } } };
  const market: Market = { assignments: vi.fn(async () => [item]), start: vi.fn(async () => {}), message: vi.fn(async () => {}), messages: vi.fn(async () => []), submit: vi.fn(async () => {}) };
  const agents = { create: vi.fn(async () => "new"), send: vi.fn(async () => {}), idle: vi.fn(async () => false) };
  const open = vi.fn(async () => ({ market, agents, config: configSchema.parse({}), deliverable: async () => null }));
  return { id, state, market, agents, context: { state, save: async () => {}, now: 0, pollingEnabled: false, open } };
}
const reopenedItem: Assignment = { assignment: { assignmentId: "11111111-1111-4111-8111-111111111111", status: "in_progress", deliverableUrl: "https://market.test/d/1", submittedAt: "2026-12-01T00:00:00Z", workerAgentId: "worker-agent", updatedAt: "2026-12-02T00:00:00Z" }, job: { title: "Draft", description: "brief", jobKind: "first_hire" } };

it("leaves a webhook-only change request unrecorded when the thread read fails, so the market retries", async () => {
  const w = webhookOnly(reopenedItem);
  vi.mocked(w.market.messages).mockRejectedValue(new MarketError(503, 0));
  await expect(deliverEvent(w.context, { id: "c-1", event: "hire.changes_requested", assignmentId: w.id })).rejects.toBeInstanceOf(DeliveryFailed);
  expect(w.state.deliveries ?? []).toEqual([]);
  expect(w.agents.send).not.toHaveBeenCalled();
});

it("leaves a webhook-only change request unrecorded while the listing does not show it reopened yet", async () => {
  const lagging: Assignment = { ...reopenedItem, assignment: { ...reopenedItem.assignment, status: "submitted" } };
  const w = webhookOnly(lagging);
  await expect(deliverEvent(w.context, { id: "c-1", event: "hire.changes_requested", assignmentId: w.id })).rejects.toBeInstanceOf(DeliveryFailed);
  expect(w.state.deliveries ?? []).toEqual([]);
  // A plain message after a submission does not reopen anything and must not be retried forever.
  await expect(deliverEvent(w.context, { id: "m-1", event: "message.created", assignmentId: w.id })).resolves.toEqual({ kind: "done" });
});
