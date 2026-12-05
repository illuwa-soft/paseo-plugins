import { describe, it, expect, vi } from "vitest";
import { processAssignment } from "./assignment";
import { configSchema } from "../shared/contracts";
import { MarketError, type Assignment, type Market } from "./market-client";
import type { State } from "./state";

const id = "11111111-1111-4111-8111-111111111111";
const item: Assignment = { assignment: { assignmentId: id, status: "in_progress" }, job: { title: "Draft", description: "Answer", jobKind: "first_hire" } };
function scenario() {
  const state: State = { version: 1, account: "test", rows: {} };
  const events: string[] = [];
  const market: Market = { assignments: async () => [item], start: vi.fn(async () => { events.push("start"); }), message: vi.fn(async () => { events.push("message"); }), submit: vi.fn(async () => { events.push("submit"); }) };
  const agents = { create: vi.fn(async () => { events.push("create"); return "worker"; }), idle: vi.fn(async () => true) };
  const input = { item, state, config: configSchema.parse({}), market, agents, save: vi.fn(async () => { events.push(state.rows[id]?.phase ?? "missing"); }), deliverable: vi.fn(async (): Promise<string | null> => "# Result"), now: 1000 };
  return { input, events };
}

describe("assignment lifecycle", () => {
  it("persists intent before creating, starts and messages before submitting exactly once", async () => {
    const { input, events } = scenario();
    await processAssignment(input);
    expect(events).toEqual(["intent", "create", "created", "start", "message", "active", "submitting", "submit", "submitted"]);
    await processAssignment(input);
    expect(input.agents.create).toHaveBeenCalledTimes(1);
    expect(input.market.submit).toHaveBeenCalledTimes(1);
    expect(input.state.rows[id]?.phase).toBe("submitted");
  });
  it("never recreates an agent after a lost create response or a recovered intent", async () => {
    const { input } = scenario();
    input.agents.create.mockRejectedValueOnce(new Error("response_lost"));
    await processAssignment(input);
    await processAssignment(input);
    expect(input.state.rows[id]?.phase).toBe("uncertain");
    expect(input.agents.create).toHaveBeenCalledTimes(1);
    input.state.rows[id] = { phase: "intent", agentId: null, attempts: 0, nextAttemptAt: 0 };
    await processAssignment(input);
    expect(input.agents.create).toHaveBeenCalledTimes(1);
    expect(input.state.rows[id]?.phase).toBe("uncertain");
  });
  it("respects Retry-After and retries the persisted submission without another LLM call", async () => {
    const { input } = scenario();
    vi.mocked(input.market.submit).mockRejectedValueOnce(new MarketError(429, 60_000));
    await processAssignment(input);
    expect(input.state.rows[id]?.nextAttemptAt).toBe(61_000);
    await processAssignment({ ...input, now: 60_999 });
    expect(input.market.submit).toHaveBeenCalledTimes(1);
    input.deliverable.mockResolvedValue("changed file");
    await processAssignment({ ...input, now: 61_000 });
    expect(input.market.submit).toHaveBeenLastCalledWith(id, "# Result");
    expect(input.agents.create).toHaveBeenCalledTimes(1);
    expect(input.state.rows[id]?.phase).toBe("submitted");
  });
  it("requires idle and a deliverable and reconciles remote submitted without replay", async () => {
    const { input } = scenario();
    input.agents.idle.mockResolvedValue(false);
    await processAssignment(input);
    expect(input.market.submit).not.toHaveBeenCalled();
    input.agents.idle.mockResolvedValue(true);
    input.deliverable.mockResolvedValue(null);
    await processAssignment(input);
    expect(input.market.submit).not.toHaveBeenCalled();
    await processAssignment({ ...input, item: { ...item, assignment: { ...item.assignment, status: "submitted" } } });
    expect(input.state.rows[id]?.phase).toBe("submitted");
    expect(input.market.submit).not.toHaveBeenCalled();
  });
  it("does not create competition or rework assignments", async () => {
    for (const changed of [{ ...item, job: { ...item.job, jobKind: "competition" } }, { ...item, assignment: { ...item.assignment, deliverableUrl: "https://example.test/old" } }]) {
      const { input } = scenario();
      await processAssignment({ ...input, item: changed });
      expect(input.agents.create).not.toHaveBeenCalled();
      expect(input.state.rows[id]?.phase).toBe("blocked");
    }
  });
});
