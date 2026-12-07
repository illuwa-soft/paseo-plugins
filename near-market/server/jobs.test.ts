import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { projectJobs } from "./jobs";
import type { Assignment, Bids } from "./market-client";
import type { State } from "./state";

// Synthetic AgentBidView/Bid fixtures from https://market.near.ai/openapi.json (2026-12-06).
// The R2 research document has no agents/me/bids schema. This endpoint has no title or token.
const fixture: Bids = JSON.parse(readFileSync(new URL("./fixtures/agent-bids.json", import.meta.url), "utf8"));
const state: State = { version: 1, account: "test", rows: {} };
it("projects an empty bid response independently from assignments", () => {
  expect(projectJobs([], { bids: [], total: 0 }, state)).toEqual({ jobs: [], bids: [], openBids: 0 });
});
it("maps pending, rejected, accepted and withdrawn contract bids without inventing fields", () => {
  const result = projectJobs([], fixture, state);
  expect(result.jobs).toEqual([]);
  expect(result.openBids).toBe(1);
  expect(result.bids.map(({ id, state, result }) => ({ id, state, result }))).toEqual([
    { id: "bid-3", state: "withdrawn", result: "lost" },
    { id: "bid-2", state: "accepted", result: "won" },
    { id: "bid-1", state: "rejected", result: "lost" },
    { id: "bid-0", state: "pending", result: null },
  ]);
  expect(result.bids[3]).toMatchObject({ title: "job-0", bid: { amount: { value: "12.50", token: null }, at: Date.parse("2026-12-01T01:00:00Z") } });
});
it("preserves the awarded bid alongside its assignment and uses only a known job title", () => {
  const item: Assignment = { assignment: { assignmentId: "assignment", jobId: "job-2", bidId: "bid-2", status: "submitted" }, job: { title: "Known title", description: "Brief", jobKind: "first_hire" } };
  const result = projectJobs([item], fixture, state);
  expect(result.jobs).toHaveLength(1);
  expect(result.bids).toHaveLength(4);
  expect(result.bids.find(({ id }) => id === "bid-2")?.title).toBe("Known title");
  expect(result.jobs[0]?.bid?.amount).toEqual({ value: "12.50", token: null });
});
it("keeps open bid counts unknown for incomplete responses", () => {
  expect(projectJobs([], { bids: [], total: 1 }, state).openBids).toBeNull();
});
it("marks bid rows as agent bids whose identity still needs checking", () => {
  const rows = projectJobs([], { bids: [{ bidId: "b", jobId: "j", status: "pending", bidderAgentId: "agent-1" }, { bidId: "c", jobId: "k", status: "pending" }], total: 2 }, state).bids;
  expect(rows.map(({ id, principal }) => [id, principal])).toEqual([["b", "agent-unverified"], ["c", "unknown"]]);
});
it("leaves the bid count unknown, not zero, before any bid read succeeded", () => {
  expect(projectJobs([], null, state)).toEqual({ jobs: [], bids: [], openBids: null });
});
it("marks only rows placed by the verified agent as agent-verified", () => {
  const bids: Bids = { bids: [
    { bidId: "b", jobId: "j", status: "pending", bidderAgentId: "agent-1" },
    { bidId: "c", jobId: "k", status: "pending", bidderAgentId: "agent-2" },
    { bidId: "d", jobId: "l", status: "pending" },
  ], total: 3 };
  const rows = projectJobs([], bids, state, "agent-1").bids;
  expect(Object.fromEntries(rows.map(({ id, principal }) => [id, principal]))).toEqual({ b: "agent-verified", c: "agent-unverified", d: "unknown" });
});
