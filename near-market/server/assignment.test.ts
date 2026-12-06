import { describe, it, expect, vi } from "vitest";
import { MAX_REWORK_ROUNDS, processAssignment, type Rework } from "./assignment";
import { configSchema, type Config } from "../shared/contracts";
import { MarketError, type Assignment, type Market, type ThreadMessage } from "./market-client";
import type { Row, State } from "./state";
import { observeJob, projectJobs } from "./jobs";

const id = "11111111-1111-4111-8111-111111111111";
const item: Assignment = { assignment: { assignmentId: id, status: "in_progress" }, job: { title: "Draft", description: "Answer", jobKind: "first_hire" } };
function scenario() {
  const state: State = { version: 1, account: "test", rows: {} };
  const events: string[] = [];
  const market: Market = { assignments: async () => [item], start: vi.fn(async () => { events.push("start"); }), message: vi.fn(async () => { events.push("message"); }), messages: vi.fn(async (): Promise<ThreadMessage[]> => []), submit: vi.fn(async () => { events.push("submit"); }) };
  const agents = { create: vi.fn(async (_item: Assignment, _config: Config, _rework?: Rework) => { events.push("create"); return "worker"; }), send: vi.fn(async (_agentId: string, _item: Assignment, _rework: Rework) => { events.push("send"); }), idle: vi.fn(async () => true), received: vi.fn(async () => false) };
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
  it("keeps the submitted round when redo clears its timestamp before the next poll", async () => {
    const { input } = scenario();
    const at = "2026-12-02T00:00:00.000Z";
    vi.mocked(input.market.submit).mockResolvedValueOnce({ submittedAt: at, updatedAt: at });
    await processAssignment(input);
    input.deliverable.mockResolvedValue(null);
    observeJob(redoItem, input.state, input.state.rows[id]);
    await processAssignment({ ...input, item: redoItem });
    const projected = projectJobs([redoItem], { bids: [], total: 0 }, input.state);
    expect(input.state.rows[id]?.round).toBe(2);
    expect(projected.jobs[0]?.history.filter((event) => event.event === "submitted")).toEqual([
      { event: "submitted", at: Date.parse(at), round: 1 },
    ]);
    observeJob({ ...redoItem, assignment: { ...redoItem.assignment, status: "submitted", submittedAt: at } }, input.state, { phase: "submitted", agentId: "worker", attempts: 0, nextAttemptAt: 0, round: 1 });
    expect(input.state.observations?.[id]?.filter((event) => event.event === "submitted")).toHaveLength(1);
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
function submittedScenario(round?: number, extra: Partial<Row> = {}) {
  const s = scenario();
  s.input.state.rows[id] = { phase: "submitted", agentId: "worker", attempts: 0, nextAttemptAt: 0, ...(round === undefined ? {} : { round }), ...extra };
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
  it("blocks and sends attention once buyer change requests exceed the cap", async () => {
    const { input } = submittedScenario(4, { changeRequests: MAX_REWORK_ROUNDS });
    await processAssignment({ ...input, item: reworkItem });
    expect(MAX_REWORK_ROUNDS).toBe(3);
    expect(input.agents.send).not.toHaveBeenCalled();
    expect(input.state.rows[id]?.phase).toBe("blocked");
    expect(input.notice).toHaveBeenCalledWith(id, "cap", 5);
  });
  it("counts change requests but not dispute redos toward the cap", async () => {
    const redo = submittedScenario(6, { changeRequests: MAX_REWORK_ROUNDS });
    redo.input.deliverable.mockResolvedValue(null);
    await processAssignment({ ...redo.input, item: redoItem });
    expect(redo.input.agents.send).toHaveBeenCalledWith("worker", redoItem, expect.objectContaining({ round: 7, kind: "redo" }));
    expect(redo.input.state.rows[id]).toMatchObject({ round: 7, changeRequests: MAX_REWORK_ROUNDS });
    const rework = submittedScenario(2, { changeRequests: 1 });
    rework.input.deliverable.mockResolvedValue(null);
    await processAssignment({ ...rework.input, item: reworkItem });
    expect(rework.input.state.rows[id]).toMatchObject({ round: 3, changeRequests: 2 });
  });
  it("marks a lost follow-up as uncertain and never resends it", async () => {
    const { input } = submittedScenario();
    input.agents.send.mockRejectedValueOnce(new Error("response_lost"));
    await processAssignment({ ...input, item: reworkItem });
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.state.rows[id]?.phase).toBe("uncertain");
  });
  it("recovers a failed dispatch on manual rework using the original round request", async () => {
    const { input } = submittedScenario();
    input.agents.send.mockRejectedValueOnce(new Error("failed_before_dispatch"));
    input.deliverable.mockResolvedValueOnce("# Previous").mockResolvedValue(null);
    vi.mocked(input.market.messages).mockResolvedValueOnce([threadMessage(null, "Original feedback", updatedAt)]);
    await processAssignment({ ...input, item: reworkItem });
    expect(input.state.rows[id]).toMatchObject({ phase: "uncertain", round: 2, changeRequests: 1 });
    const originalRequest = input.agents.send.mock.calls[0]?.[2];

    const manual = { ...input, item: reworkItem, manual: true };
    await processAssignment(manual);
    await processAssignment(manual);
    expect(input.agents.send).toHaveBeenCalledTimes(2);
    expect(input.agents.send).toHaveBeenLastCalledWith("worker", reworkItem, originalRequest);
    expect(input.agents.create).not.toHaveBeenCalled();
    expect(input.state.rows[id]).toMatchObject({ phase: "active", round: 2, changeRequests: 1 });
  });
  it("waits for a busy agent and resumes a received follow-up without sending again", async () => {
    const { input } = submittedScenario();
    input.agents.send.mockRejectedValueOnce(new Error("response_lost"));
    input.deliverable.mockResolvedValue(null);
    await processAssignment({ ...input, item: reworkItem });
    const manual = { ...input, item: reworkItem, manual: true };
    input.agents.idle.mockResolvedValueOnce(false);
    await processAssignment(manual);
    expect(input.agents.received).not.toHaveBeenCalled();
    expect(input.state.rows[id]?.phase).toBe("uncertain");

    input.agents.received.mockResolvedValueOnce(true);
    await processAssignment(manual);
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.state.rows[id]).toMatchObject({ phase: "active", round: 2 });
  });
  it("leaves a host receipt with unknown outcome uncertain", async () => {
    const { input } = submittedScenario(2, { phase: "uncertain", changeRequests: 1 });
    input.agents.send.mockRejectedValueOnce(new Error("agent_request_outcome_unknown"));
    await processAssignment({ ...input, item: reworkItem, manual: true });
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.market.message).not.toHaveBeenCalled();
    expect(input.state.rows[id]).toMatchObject({ phase: "uncertain", round: 2, changeRequests: 1 });
  });
  it("backs off without changing the round when the thread cannot be read", async () => {
    const { input } = submittedScenario();
    vi.mocked(input.market.messages).mockRejectedValueOnce(new MarketError(429, 60_000));
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).not.toHaveBeenCalled();
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", nextAttemptAt: 61_000 });
    expect(input.state.rows[id]?.round).toBeUndefined();
  });
  it("ignores a listing not updated since the market's own submission time and reopens once it moves", async () => {
    const { input } = submittedScenario();
    input.deliverable.mockImplementation(async (_id, round) => `# Round ${round}`);
    vi.mocked(input.market.submit).mockResolvedValue({ submittedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-04T00:00:01.000Z" });
    await processAssignment({ ...input, item: reworkItem });
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", round: 2, marketSubmittedAt: "2026-12-04T00:00:01.000Z" });
    // A listing fetched before the round-2 submission still shows the old change request.
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledOnce();
    expect(input.state.rows[id]?.round).toBe(2);
    const next = { ...reworkItem, assignment: { ...reworkItem.assignment, submittedAt: "2026-12-04T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z" } };
    await processAssignment({ ...input, item: next });
    expect(input.agents.send).toHaveBeenCalledTimes(2);
    expect(input.state.rows[id]?.round).toBe(3);
  });
  it("falls back to the listing's updatedAt when the submit response has no timestamp", async () => {
    const { input } = submittedScenario();
    await processAssignment({ ...input, item: reworkItem });
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", round: 2, marketSubmittedAt: updatedAt });
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledOnce();
  });
  it("treats a row as fresh when the listing has no updatedAt or the row has no market time", async () => {
    const missing = submittedScenario(2, { marketSubmittedAt: "2026-12-04T00:00:00.000Z" });
    const { updatedAt: _dropped, ...withoutUpdatedAt } = reworkItem.assignment;
    await processAssignment({ ...missing.input, item: { ...reworkItem, assignment: withoutUpdatedAt } });
    expect(missing.input.agents.send).toHaveBeenCalledOnce();
    const legacy = submittedScenario(2);
    await processAssignment({ ...legacy.input, item: reworkItem });
    expect(legacy.input.agents.send).toHaveBeenCalledOnce();
  });
  it("records the market's submission time when the listing confirms submitted", async () => {
    const { input } = submittedScenario(2, { phase: "submitting", markdown: "# Round 2" });
    await processAssignment({ ...input, item: { ...reworkItem, assignment: { ...reworkItem.assignment, status: "submitted", submittedAt: "2026-12-06T00:00:00.000Z" } } });
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", marketSubmittedAt: "2026-12-06T00:00:00.000Z" });
    const second = submittedScenario(2);
    await processAssignment({ ...second.input, item: { ...reworkItem, assignment: { ...reworkItem.assignment, status: "submitted", submittedAt: null } } });
    expect(second.input.state.rows[id]?.marketSubmittedAt).toBe(updatedAt);
  });
  it("continues without the previous deliverable when it cannot be read", async () => {
    const { input } = submittedScenario();
    input.deliverable.mockImplementation(async (_id, round) => { if (round === 1) throw new Error("deliverable_size"); return null; });
    await processAssignment({ ...input, item: reworkItem });
    expect(input.agents.send).toHaveBeenCalledWith("worker", reworkItem, expect.objectContaining({ round: 2, previous: null }));
    expect(input.state.rows[id]?.phase).toBe("active");
  });
  it("sends attention when a rejected thread read blocks the rework", async () => {
    const { input } = submittedScenario();
    vi.mocked(input.market.messages).mockRejectedValueOnce(new MarketError(403, 0));
    await processAssignment({ ...input, item: reworkItem });
    expect(input.state.rows[id]?.phase).toBe("blocked");
    expect(input.notice).toHaveBeenCalledWith(id, "failed", 2);
  });
  it("contains a thread read failure for an unknown row and retries it after the backoff", async () => {
    const { input } = scenario();
    vi.mocked(input.market.messages).mockRejectedValueOnce(new MarketError(429, 60_000));
    await expect(processAssignment({ ...input, item: reworkItem })).resolves.toBeUndefined();
    expect(input.state.rows[id]).toMatchObject({ phase: "submitted", agentId: null, round: 1, attempts: 1, nextAttemptAt: 61_000 });
    expect(input.agents.create).not.toHaveBeenCalled();
    input.deliverable.mockResolvedValue(null);
    await processAssignment({ ...input, item: reworkItem, now: 61_000 });
    expect(input.agents.create).toHaveBeenCalledWith(reworkItem, input.config, expect.objectContaining({ round: 2, kind: "rework" }));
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
