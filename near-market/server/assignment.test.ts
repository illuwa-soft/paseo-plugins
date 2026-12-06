import { describe, it, expect, vi } from "vitest";
import { MAX_REWORK_ROUNDS, processAssignment, type Rework } from "./assignment";
import { configSchema, type Config } from "../shared/contracts";
import { MarketError, type Assignment, type Market, type ThreadMessage } from "./market-client";
import type { State } from "./state";

const id = "11111111-1111-4111-8111-111111111111";
const item: Assignment = { assignment: { assignmentId: id, status: "in_progress" }, job: { title: "Draft", description: "Answer", jobKind: "first_hire" } };
function scenario() {
  const state: State = { version: 1, account: "test", rows: {} };
  const events: string[] = [];
  const market: Market = { assignments: async () => [item], start: vi.fn(async () => { events.push("start"); }), message: vi.fn(async () => { events.push("message"); }), messages: vi.fn(async (): Promise<ThreadMessage[]> => []), submit: vi.fn(async () => { events.push("submit"); }) };
  const agents = { create: vi.fn(async (_item: Assignment, _config: Config, _rework?: Rework) => { events.push("create"); return "worker"; }), send: vi.fn(async (_agentId: string, _item: Assignment, _rework: Rework) => { events.push("send"); }), idle: vi.fn(async () => true) };
  const input = { item, state, config: configSchema.parse({}), market, agents, save: vi.fn(async () => { events.push(state.rows[id]?.phase ?? "missing"); }), deliverable: vi.fn(async (_id: string, _round: number): Promise<string | null> => "# Result"), notice: vi.fn(), now: 1000 };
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
  it("keeps competition assignments with an earlier deliverable blocked", async () => {
    const { input } = scenario();
    await processAssignment({ ...input, item: { ...item, job: { ...item.job, jobKind: "competition" }, assignment: { ...item.assignment, deliverableUrl: "https://example.test/old" } } });
    expect(input.agents.create).not.toHaveBeenCalled();
    expect(input.state.rows[id]?.phase).toBe("blocked");
  });
});

const submittedAt = "2026-12-01T00:00:00.000Z";
const workerAgentId = "202303ab-0000-4000-8000-000000000001";
const updatedAt = "2026-12-03T00:00:00.000Z";
const reworkItem: Assignment = { ...item, assignment: { ...item.assignment, deliverableUrl: "https://market.test/d/1", submittedAt, workerAgentId, updatedAt } };
const redoItem: Assignment = { ...item, assignment: { ...item.assignment, deliverableUrl: "https://market.test/d/1", submittedAt: null, workerAgentId, updatedAt } };
// The real thread shape: no senderSide; the worker is told apart by its market agent id.
function threadMessage(senderAgentId: string | null, body: string, createdAt: string): ThreadMessage {
  return { messageId: `m-${body}`, senderAgentId, body, createdAt };
}
function submittedScenario(round?: number) {
  const s = scenario();
  s.input.state.rows[id] = { phase: "submitted", agentId: "worker", attempts: 0, nextAttemptAt: 0, ...(round === undefined ? {} : { round }) };
  return s;
}

describe("rework and dispute redo", () => {
  it("detects a change request, reuses the agent with buyer feedback after the last submission, and advances to round 2", async () => {
    const { input, events } = submittedScenario();
    vi.mocked(input.market.messages).mockResolvedValue([
      threadMessage(null, "Please add sources", "2026-12-02T00:00:00.000Z"),
      threadMessage(workerAgentId, "ack", "2026-12-02T01:00:00.000Z"),
      threadMessage(null, "old remark", "2026-11-30T00:00:00.000Z"),
      threadMessage("buyer-agent", "Also shorten it", "2026-12-03T00:00:00.000Z"),
    ]);
    input.deliverable.mockImplementation(async (_id, round) => round === 2 ? "# Round 2" : "# Round 1");
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.create).not.toHaveBeenCalled();
    expect(input.agents.send).toHaveBeenCalledWith("worker", reworkItem, { round: 2, kind: "rework", feedback: ["Please add sources", "Also shorten it"], previous: "# Round 1", deliverableUrl: "https://market.test/d/1" });
    expect(input.market.start).not.toHaveBeenCalled();
    expect(input.market.message).toHaveBeenCalledWith(id, 2);
    expect(input.market.submit).toHaveBeenCalledWith(id, "# Round 2");
    expect(events).toEqual(["intent", "send", "created", "message", "active", "submitting", "submit", "submitted"]);
    expect(input.state.rows[id]?.round).toBe(2);
    expect(input.notice).not.toHaveBeenCalled();
  });
  it("never resubmits an earlier round's file while the new round's file is missing", async () => {
    const { input } = submittedScenario();
    input.deliverable.mockImplementation(async (_id, round) => round === 1 ? "# Round 1" : null);
    await processAssignment({ ...input, item: reworkItem });
    expect(input.market.submit).not.toHaveBeenCalled();
    expect(input.deliverable).toHaveBeenLastCalledWith(id, 2);
    expect(input.state.rows[id]?.phase).toBe("active");
    input.deliverable.mockImplementation(async (_id, round) => round === 2 ? "# Round 2" : "# Round 1");
    await processAssignment({ ...input, item: reworkItem });
    expect(input.market.submit).toHaveBeenCalledOnce();
    expect(input.market.submit).toHaveBeenCalledWith(id, "# Round 2");
  });
  it("increments the round from the saved row and sends each round once", async () => {
    const { input } = submittedScenario(2);
    input.deliverable.mockImplementation(async (_id, round) => round === 3 ? null : "# Earlier");
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledWith("worker", reworkItem, expect.objectContaining({ round: 3 }));
    expect(input.state.rows[id]?.round).toBe(3);
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledOnce();
  });
  it("redoes a dispute without reading the thread and sends attention", async () => {
    const { input } = submittedScenario();
    await processAssignment({ ...input, item: redoItem });
    expect(input.market.messages).not.toHaveBeenCalled();
    expect(input.agents.send).toHaveBeenCalledWith("worker", redoItem, expect.objectContaining({ round: 2, kind: "redo", feedback: [] }));
    expect(input.notice).toHaveBeenCalledWith(id, "redo", 2);
  });
  it("blocks and sends attention once the rework cap is exceeded", async () => {
    const { input } = submittedScenario(1 + MAX_REWORK_ROUNDS);
    await processAssignment({ ...input, item: reworkItem });
    expect(MAX_REWORK_ROUNDS).toBe(3);
    expect(input.agents.send).not.toHaveBeenCalled();
    expect(input.state.rows[id]?.phase).toBe("blocked");
    expect(input.notice).toHaveBeenCalledWith(id, "cap", 2 + MAX_REWORK_ROUNDS);
  });
  it("marks a lost follow-up as uncertain and never resends it", async () => {
    const { input } = submittedScenario();
    input.agents.send.mockRejectedValueOnce(new Error("response_lost"));
    await processAssignment({ ...input, item: reworkItem });
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.state.rows[id]?.phase).toBe("uncertain");
  });
  it("backs off without changing the round when the thread cannot be read", async () => {
    const { input } = submittedScenario();
    vi.mocked(input.market.messages).mockRejectedValueOnce(new MarketError(429, 60_000));
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).not.toHaveBeenCalled();
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", nextAttemptAt: 61_000 });
    expect(input.state.rows[id]?.round).toBeUndefined();
  });
  it("ignores a stale listing from before our own submission and reopens once the market updates", async () => {
    const { input } = submittedScenario();
    input.deliverable.mockImplementation(async (_id, round) => `# Round ${round}`);
    const submitTime = Date.parse("2026-12-04T00:00:00.000Z");
    await processAssignment({ ...input, item: reworkItem, now: submitTime });
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", round: 2, submittedAt: submitTime });
    // A listing fetched before the round-2 submission still shows the old change request.
    await processAssignment({ ...input, item: reworkItem, now: submitTime + 1000 });
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.state.rows[id]?.round).toBe(2);
    const next = { ...reworkItem, assignment: { ...reworkItem.assignment, submittedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z" } };
    await processAssignment({ ...input, item: next, now: submitTime + 2000 });
    expect(input.agents.send).toHaveBeenCalledTimes(2);
    expect(input.state.rows[id]?.round).toBe(3);
  });
  it("handles an unknown non-competition row with an earlier deliverable through a per-round agent", async () => {
    const { input } = scenario();
    input.deliverable.mockImplementation(async (_id, round) => round === 2 ? "# Round 2" : null);
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.create).toHaveBeenCalledWith(reworkItem, input.config, expect.objectContaining({ round: 2, kind: "rework", previous: null }));
    expect(input.market.start).not.toHaveBeenCalled();
    expect(input.market.submit).toHaveBeenCalledWith(id, "# Round 2");
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", round: 2 });
  });
});
