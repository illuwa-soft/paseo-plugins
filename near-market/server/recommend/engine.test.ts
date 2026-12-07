import { describe, expect, it } from "vitest";
import { RECOMMENDATION_POLICY, type Candidate, type GateId } from "../../shared/recommendation";
import { job } from "../fixtures/fake-market";
import { sha256 } from "./canonical";
import type { BoardRun } from "./collect";
import { evaluate, type SemanticJudgment } from "./engine";

function run(jobs: Record<string, unknown>[], finishedAt = "2026-12-07T00:00:00.000Z"): BoardRun {
  const body = JSON.stringify({ jobs });
  return {
    schema: "near-market.board-run.v1", runId: "run-1", startedAt: "2026-12-06T23:59:00.000Z", finishedAt, caller: "agent-token",
    complete: true, partialReasons: [], contentHash: sha256(body), policyVersion: RECOMMENDATION_POLICY.version,
    gateTableVersion: RECOMMENDATION_POLICY.gateTableVersion, costTableVersion: RECOMMENDATION_POLICY.costTableVersion, criteria: null,
    pages: [{ url: "https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=0", query: { sort: "budget", limit: "100", offset: "0" },
      offset: 0, status: 200, sha256: sha256(body), body, marketError: null, jobs: jobs.length, error: null, fetchedAt: finishedAt }],
  };
}
// The #65 cases share confirmed meaning judgments, so only the changed input decides the result.
const confirmed = (jobId: string): SemanticJudgment[] => (["paid_work", "eligibility", "delivery_terms"] as const).map((gateId) =>
  ({ gateId, choice: "pass", source: "manual", confidence: null, reason: "가상 사례 공통 조건", evidenceHash: `e-${gateId}`, at: "2026-12-06T00:00:00Z" }));
const one = (jobs: Record<string, unknown>[], judged = true) => {
  const id = String(jobs[0]?.jobId);
  return evaluate({ run: run(jobs), evaluatedAt: "2026-12-07T00:00:00.000Z", criteria: null, inputs: { revision: null }, judgments: judged ? { [id]: confirmed(id) } : {}, policy: RECOMMENDATION_POLICY });
};
const gateOf = (row: Candidate | undefined, id: GateId) => row?.gateResults.find((entry) => entry.id === id);

describe("#65 hypothetical cases this ticket's engine decides", () => {
  it("excludes a USD job on currency, which no net payout can override", () => {
    const row = one([job(1, { budgetToken: "USD" })]).candidates.public[0];
    expect(row?.outcome).toBe("exclude");
    expect(gateOf(row, "currency")).toMatchObject({ status: "exclude", source: "structured", reason: "USDC가 아닌 통화(USD): 순수령 계산으로 우회 불가" });
  });
  it("holds a verified-only job while the worker's badge is unconfirmed", () => {
    const row = one([job(2, { minBuilderVerification: "verified" })]).candidates.public[0];
    expect(row?.outcome).toBe("hold");
    expect(row?.rank).toBeNull();
    expect(gateOf(row, "eligibility")).toMatchObject({ status: "hold", source: "structured", reason: "자격 미확인: verified 배지 요구, 수행 주체 증거 없음" });
    expect(gateOf(row, "eligibility")?.next).toEqual(["수행 주체의 검증 배지·verifiable 능력 증거"]);
  });
  it("holds a job with a budget of 50 and no proposed amount, never copying the budget into A", () => {
    const row = one([job(3, { budgetAmount: "50" })]).candidates.public[0];
    expect(row?.outcome).toBe("hold");
    expect([row?.A, row?.amountSource, row?.netLow, row?.netBase, row?.netHigh]).toEqual([null, null, null, null, null]);
    expect(gateOf(row, "economics")).toMatchObject({ status: "hold", reason: "제안 예정액(A) 필요: 공고 예산(50 USDC)은 A로 쓰지 않음" });
    expect(gateOf(row, "economics")?.next).toEqual(["제안 예정액 A와 출처", "비용 low/base/high 견적"]);
  });
});

describe("structured gates", () => {
  it("holds a missing currency and records the missing field instead of a default", () => {
    const { budgetToken: _token, ...withoutToken } = job(4);
    const row = one([withoutToken]).candidates.public[0];
    expect(gateOf(row, "currency")).toMatchObject({ status: "hold", reason: "통화(budgetToken) 없음" });
    expect(row?.missing).toContainEqual({ field: "budgetToken", reason: "보드 응답에 없음" });
    expect(row?.budgetToken).toBeNull();
  });
  it("holds a missing budget as an unknown amount", () => {
    const row = one([job(5, { budgetAmount: null })]).candidates.public[0];
    expect(gateOf(row, "economics")?.reason).toBe("금액 불명: 공고 예산 없음, 제안 예정액(A) 필요");
  });
  it("excludes a passed entries deadline and a test run, and holds meaning gates without a stored judgment", () => {
    const result = one([job(6, { entriesCloseAt: "2026-12-06T00:00:00Z", jobKind: "competition" }), job(7, { isTestRun: true })], false);
    const [closed, test] = result.candidates.public;
    expect(gateOf(closed, "schedule_capacity")).toMatchObject({ status: "exclude", reason: "마감 경과: entriesCloseAt 2026-12-06T00:00:00Z" });
    expect(gateOf(test, "paid_work")).toMatchObject({ status: "exclude" });
    const open = one([job(8)], false).candidates.public[0];
    expect(gateOf(open, "paid_work")).toMatchObject({ status: "hold", source: "policy", reason: "의미 판정 필요: 실제 납품물과 작업 대가" });
    expect(gateOf(open, "delivery_terms")).toMatchObject({ status: "hold", reason: "의미 판정 필요: 납품·검수·지급 조건" });
  });
  it("judges a deadline at the evaluation time, not at the run's collection time", () => {
    const jobs = [job(9, { entriesCloseAt: "2026-12-07T06:00:00Z" })];
    const at = (evaluatedAt: string) => gateOf(evaluate({ run: run(jobs), evaluatedAt, criteria: null, inputs: { revision: null }, judgments: {},
      policy: RECOMMENDATION_POLICY }).candidates.public[0], "schedule_capacity")?.status;
    // The run was collected at 00:00, before the deadline; reading it after the deadline excludes the job.
    expect([at("2026-12-07T05:59:00.000Z"), at("2026-12-07T06:01:00.000Z")]).toEqual(["hold", "exclude"]);
  });
  it("names the policy's pass currency when it excludes another one", () => {
    const row = one([job(13, { budgetToken: "NEAR" })]).candidates.public[0];
    expect(gateOf(row, "currency")?.reason).toBe(`${RECOMMENDATION_POLICY.passCurrency}가 아닌 통화(NEAR): 순수령 계산으로 우회 불가`);
  });
  it("puts private-agent and quote-only jobs apart from public candidates and counts only public ones", () => {
    const result = one([job(10), job(11, { isPrivate: true }), job(12, { invitedAgentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", quoteState: "waiting" })], false);
    expect(result.candidates.public.map(({ jobId }) => jobId.slice(-2))).toEqual(["10"]);
    expect(result.candidates.private.map(({ jobId }) => jobId.slice(-2))).toEqual(["11"]);
    expect(result.candidates.quote.map(({ jobId }) => jobId.slice(-2))).toEqual(["12"]);
    expect(result.counts).toEqual({ pass: 0, hold: 1, exclude: 0 });
  });
});

describe("reproduction", () => {
  it("gives the same output hash for the same inputs, and another for another judgment", () => {
    const jobs = [job(20), job(21, { budgetToken: "USD" }), job(22, { minBuilderVerification: "verified" })];
    const input = { run: run(jobs), evaluatedAt: "2026-12-07T00:00:00.000Z", criteria: { revision: "r1", sha256: "c".repeat(64) }, inputs: { revision: null }, judgments: {}, policy: RECOMMENDATION_POLICY };
    const first = evaluate(input);
    const again = evaluate(structuredClone(input));
    expect(again.outputHash).toBe(first.outputHash);
    expect(again.inputHash).toBe(first.inputHash);
    expect(again).toEqual(first);
    const id = String(jobs[0]?.jobId);
    const judged = evaluate({ ...input, judgments: { [id]: confirmed(id) } });
    expect(judged.outputHash).not.toBe(first.outputHash);
    expect([first.policyVersion, first.gateTableVersion]).toEqual(["recommendation-v1", "recommendation-v1.gates.1"]);
  });
});
