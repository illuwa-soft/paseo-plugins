import { describe, expect, it } from "vitest";
import { RECOMMENDATION_POLICY, type Candidate, type GateId } from "../../shared/recommendation";
import { job } from "../fixtures/fake-market";
import { sha256 } from "./canonical";
import type { BoardRun } from "./collect";
import type { CostLine, EconomicsSnapshot } from "../../shared/economics";
import { evaluate, type EngineJobInputs, type OperatorInputs, type SemanticJudgment, type Workload } from "./engine";
import { workloadOf, type WorkloadSource } from "./workload";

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
// "schedule" stands for a stored reading of the body's delivery deadline, or the proposed delivery period and selection window.
const confirmed = (jobId: string): SemanticJudgment[] => (["paid_work", "eligibility", "delivery_terms", "schedule"] as const).map((gateId) =>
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

describe("#65 hypothetical cases with operator inputs (#73)", () => {
  // Common conditions: one-off, USDC, clear acceptance, eligibility, schedule and capacity confirmed,
  // A=50 and C=15..25 (base 18), so N=22.50..32.50 (base 29.50).
  const economics: EconomicsSnapshot = {
    hourlyRate: "5", costTableVersion: "ops-2026-12-07", availableHours: "8", containerLimit: "10", sha256: "s".repeat(64),
    rates: [{ id: "tok", kind: "token", label: "토큰", unit: "1M tokens", price: "1" }, { id: "box", kind: "container", label: "컨테이너", unit: "hour", price: "1" }],
  };
  const line = (id: string, kind: CostLine["kind"], phase: CostLine["phase"], low: string | null, base: string | null, high: string | null, rateId: string | null = null): CostLine =>
    ({ id, kind, phase, rateId, label: id, low, base, high });
  const commonCosts = (): CostLine[] => [
    line("tokens", "token", "pre_award", "1", "1", "1", "tok"),
    line("containers", "container", "post_award", "2", "2", "2", "box"),
    line("proposal", "time", "pre_award", "1", "1", "1"),
    line("delivery", "time", "post_award", "1.4", "2", "3.4"),
  ];
  const common = (patch: Partial<EngineJobInputs> = {}): EngineJobInputs =>
    ({ amount: "50", amountSource: "proposed", costs: commonCosts(), competition: null, buyerHistory: null, ...patch });
  const judged = (id: string, extra: SemanticJudgment[] = []): SemanticJudgment[] => [...confirmed(id),
    { gateId: "lane", choice: "one_off", source: "manual", confidence: null, reason: "일회성 납품", evidenceHash: "e-lane", at: "2026-12-06T00:00:00Z" }, ...extra];
  const ids = { normal: 101, eligibility: 102, currency: 103, cost: 104, competition: 105, capacity: 106, amount: 107, lowFollowup: 108 } as const;
  const jobs = [
    job(ids.normal), job(ids.eligibility, { minBuilderVerification: "verified" }), job(ids.currency, { budgetToken: "USD" }), job(ids.cost),
    job(ids.competition, { maxSlots: 1, currentMaxSlots: 0 }), job(ids.capacity), job(ids.amount, { budgetAmount: "50" }), job(ids.lowFollowup),
  ];
  const idOf = (index: number) => String(job(index).jobId);
  const inputs: OperatorInputs = {
    revision: "3",
    // Explicitly no containers: null would be an unknown usage and hold the capacity gate.
    myself: { commitments: [{ id: "m1", label: "Myself 진행 중 잡", hours: "2", containerUnits: "0" }], complete: true, confirmedAt: "2026-12-06T12:00:00Z" },
    jobs: {
      [idOf(ids.normal)]: common({ competition: { count: 1, observedAt: "2026-12-06T12:00:00Z", source: "구매자 공개 답변" } }),
      [idOf(ids.eligibility)]: common(),
      [idOf(ids.currency)]: common(),
      [idOf(ids.cost)]: common({ costs: [...commonCosts().filter(({ kind }) => kind !== "container"), line("containers", "container", "post_award", null, null, null, "box")] }),
      [idOf(ids.competition)]: common(),
      // Committed 2h plus this candidate's 7h post-award high estimate: 9h selected at once against 8h available.
      [idOf(ids.capacity)]: common({ costs: [...commonCosts().filter(({ id }) => id !== "delivery"), line("delivery", "time", "post_award", "1.4", "2", "7")] }),
      [idOf(ids.amount)]: common({ amount: null, amountSource: null }),
      [idOf(ids.lowFollowup)]: common({ amount: "3", costs: [line("misc", "other", "post_award", "4", "5", "6")] }),
    },
  };
  const weak: SemanticJudgment = { gateId: "followup", choice: "weak", source: "manual", confidence: null, reason: "향후 우선 고려 문구", evidenceHash: "e-f", at: "2026-12-06T00:00:00Z" };
  // The agent's bid and assignment list read completely, with nothing pending.
  const none: Workload = { complete: true, reason: null, items: [] };
  // The pending bid on job 900 below has a stored schedule judgment, so its selection timing and SLA are known.
  const pendingSchedule: SemanticJudgment = { gateId: "schedule", choice: "pass", source: "manual", confidence: null, reason: "선정 시점·납품 SLA 확인", evidenceHash: "e-900", at: "2026-12-06T00:00:00Z" };
  const input = (workload: Workload = none, extraJobs: OperatorInputs["jobs"] = {}) => ({
    run: run(jobs), evaluatedAt: "2026-12-07T00:00:00.000Z", criteria: null, inputs: { ...inputs, jobs: { ...inputs.jobs, ...extraJobs } }, economics, workload,
    policy: RECOMMENDATION_POLICY,
    judgments: <Record<string, SemanticJudgment[]>>{ "900": [pendingSchedule],
      ...Object.fromEntries(Object.values(ids).map((index) => [idOf(index), judged(idOf(index), index === ids.lowFollowup ? [weak] : [])])) },
  });
  const result = evaluate(input());
  const row = (index: number) => result.candidates.public.find(({ jobId }) => jobId === idOf(index));

  it("reproduces each case's result and rank", () => {
    const table = Object.entries(ids).map(([name, index]) => [name, row(index)?.outcome, row(index)?.rank]);
    expect(table).toEqual([
      ["normal", "pass", 1], ["eligibility", "hold", null], ["currency", "exclude", null], ["cost", "hold", null],
      ["competition", "pass", 2], ["capacity", "hold", null], ["amount", "hold", null], ["lowFollowup", "exclude", null],
    ]);
    expect(result.candidates.public.slice(0, 2).map(({ jobId }) => jobId)).toEqual([idOf(ids.normal), idOf(ids.competition)]);
  });
  it("normal: passes with N_low 22.50 and low competition", () => {
    expect(row(ids.normal)).toMatchObject({ A: "50", amountSource: "proposed", costLow: "15", costBase: "18", costHigh: "25",
      netLow: "22.5", netBase: "29.5", netHigh: "32.5", competition: "low", lane: "one_off", rank: 1 });
    expect(row(ids.normal)?.gateResults.every(({ status }) => status === "pass")).toBe(true);
    expect(gateOf(row(ids.normal), "schedule_capacity")?.reason).toContain("Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 3.4시간 = 5.4시간, 가용 8시간");
  });
  it("unconfirmed eligibility holds without a rank", () => {
    expect(gateOf(row(ids.eligibility), "eligibility")).toMatchObject({ status: "hold", reason: "자격 미확인: verified 배지 요구, 수행 주체 증거 없음" });
  });
  it("USD is excluded even with a positive net payout", () => {
    expect(row(ids.currency)?.netLow).toBe("22.5");
    expect(gateOf(row(ids.currency), "currency")?.status).toBe("exclude");
  });
  it("unknown container cost holds with no N, never as zero", () => {
    expect([row(ids.cost)?.netLow, row(ids.cost)?.netBase, row(ids.cost)?.netHigh, row(ids.cost)?.costBase]).toEqual([null, null, null, null]);
    expect(gateOf(row(ids.cost), "economics")).toMatchObject({ status: "hold", reason: "비용 불명: 컨테이너 containers: 수량 미확인(0으로 대체하지 않음)" });
  });
  it("unknown competition passes behind the normal case on the same money, with no bonus", () => {
    expect(row(ids.competition)).toMatchObject({ competition: "unknown", netLow: "22.5", netBase: "29.5", rank: 2,
      tieNote: "실수령·구매 이력 동률, 경쟁 낮음 우선(높음·미확인은 가점 없음)", overlappingRangeWarning: true });
    expect(row(ids.normal)?.overlappingRangeWarning).toBe(true);
    expect(row(ids.competition)?.sortKey).toEqual(["lane:one_off", "netLow:22.5", "netBase:29.5", "buyerHistory:unknown", "competition:unknown", "followup:unknown", `jobId:${idOf(ids.competition)}`]);
  });
  it("concurrent wins over capacity hold as capacity_hold", () => {
    expect(gateOf(row(ids.capacity), "schedule_capacity")).toMatchObject({ status: "hold",
      reason: "capacity_hold: 동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 7시간 = 9시간, 가용 8시간 초과(입찰 자동 철회 없음)" });
    expect(row(ids.capacity)?.capacityScenario).toBe("동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 7시간 = 9시간, 가용 8시간");
  });
  it("holds the schedule gate when the body's delivery deadline or the proposed period and selection window are unread (S2)", () => {
    // The body says delivery was due before the evaluation time; with no stored schedule judgment the gate must not pass.
    const sample = input();
    const page = sample.run.pages[0]!;
    const body = JSON.parse(page.body!);
    body.jobs[0].description = "Final delivery must be completed by 2026-12-01T00:00:00Z.";
    page.body = JSON.stringify(body);
    const withoutSchedule = { ...sample, judgments: { ...sample.judgments, [idOf(ids.normal)]: sample.judgments[idOf(ids.normal)]!.filter(({ gateId }) => gateId !== "schedule") } };
    const row = evaluate(withoutSchedule).candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));
    expect(gateOf(row, "schedule_capacity")).toMatchObject({ status: "hold", source: "policy",
      reason: "일정 확인 필요: 본문 납품 기한(SLA) 또는 제안 납품기간·선정 가능 기간 판정 없음, 일반 마감 없음은 마감 없음이 아님",
      next: ["본문 납품 기한 또는 제안 납품기간·선정 가능 기간의 일정 의미 판정"] });
    // The hours and containers are still checked, so the scenario stays visible.
    expect([row?.outcome, row?.rank, row?.capacityScenario]).toEqual(["hold", null,
      "동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 3.4시간 = 5.4시간, 가용 8시간 · 컨테이너 2/10"]);
  });
  it("follows a stored schedule judgment: a passed delivery deadline excludes, an open question holds", () => {
    const judge = (choice: string, reason: string) => {
      const sample = input();
      const list = sample.judgments[idOf(ids.normal)]!.filter(({ gateId }) => gateId !== "schedule");
      list.push({ gateId: "schedule", choice, source: "router", confidence: 0.9, reason, evidenceHash: "e-s", at: "2026-12-06T01:00:00Z" });
      return gateOf(evaluate({ ...sample, judgments: { ...sample.judgments, [idOf(ids.normal)]: list } }).candidates.public
        .find(({ jobId }) => jobId === idOf(ids.normal)), "schedule_capacity");
    };
    expect(judge("exclude", "본문 납품 기한 2026-12-01 경과")).toMatchObject({ status: "exclude", source: "judgment:router", reason: "일정 제외: 본문 납품 기한 2026-12-01 경과" });
    expect(judge("hold", "선정 가능 기간 불명")).toMatchObject({ status: "hold", source: "judgment:router", reason: "일정 확인 필요: 선정 가능 기간 불명",
      next: ["본문 납품 기한 또는 제안 납품기간·선정 가능 기간의 일정 의미 판정"] });
    expect(judge("pass", "제안 납품기간 3일, 선정 가능 기간 안")).toMatchObject({ status: "pass",
      reason: "용량 확인: 동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 3.4시간 = 5.4시간, 가용 8시간 · 컨테이너 2/10, 일정: 제안 납품기간 3일, 선정 가능 기간 안, 일반 마감 없음은 마감 없음이 아님" });
  });
  it("a missing amount holds and the budget is not copied into A", () => {
    expect([row(ids.amount)?.A, row(ids.amount)?.amountSource, row(ids.amount)?.netLow]).toEqual([null, null, null]);
    expect(gateOf(row(ids.amount), "economics")?.reason).toBe("제안 예정액(A) 필요: 공고 예산(50 USDC)은 A로 쓰지 않음");
  });
  it("low income with a weak follow-up is excluded at N_high = -1.15", () => {
    expect(row(ids.lowFollowup)).toMatchObject({ netHigh: "-1.15", followup: "weak", outcome: "exclude" });
    expect(gateOf(row(ids.lowFollowup), "economics")).toMatchObject({ status: "exclude", reason: "경제성 제외: 상한 N_high=-1.15 ≤ 0, 후속 약속으로 손실 상쇄 안 함" });
  });
  it("gives the same output hash for the same inputs and another one after an input changes", () => {
    const again = evaluate(structuredClone(input()));
    expect([again.outputHash, again.inputHash, again.inputsRevision]).toEqual([result.outputHash, result.inputHash, 3]);
    const changed = input(none, { [idOf(ids.normal)]: common({ amount: "51" }) });
    expect(evaluate(changed).outputHash).not.toBe(result.outputHash);
  });
  it("holds capacity while the Myself list is not confirmed complete", () => {
    const unconfirmed = evaluate({ ...input(), inputs: { ...inputs, myself: { ...inputs.myself!, complete: false } } });
    const normal = unconfirmed.candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));
    expect(gateOf(normal, "schedule_capacity")).toMatchObject({ status: "hold", reason: expect.stringContaining("capacityComplete=false") });
    expect([normal?.outcome, normal?.rank, normal?.netLow]).toEqual(["hold", null, "22.5"]);
  });

  // Agent-side load: a pending bid on job 900 and a confirmed assignment on job 901, both outside this run.
  const delivery = (high: string) => common({ costs: [line("delivery", "time", "post_award", "1", "1", high)] });
  const bid = { kind: "bid" as const, ref: "bid-900", jobId: "900" };
  const assignment = { kind: "assignment" as const, ref: "asg-901", jobId: "901" };
  const normalWith = (workload: Workload, extraJobs: OperatorInputs["jobs"] = {}) =>
    evaluate(input(workload, extraJobs)).candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));

  it("adds pending agent bids and confirmed assignments to the concurrent-win scenario and holds over capacity", () => {
    const within = normalWith({ complete: true, reason: null, items: [bid, assignment] }, { "900": delivery("1"), "901": delivery("1.5") });
    expect(within).toMatchObject({ outcome: "pass", rank: 1,
      capacityScenario: "동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 2.5시간 + 이 후보 3.4시간 = 7.9시간, 가용 8시간 · 컨테이너 2/10" });
    const over = normalWith({ complete: true, reason: null, items: [bid, assignment] }, { "900": delivery("1"), "901": delivery("2") });
    expect(gateOf(over, "schedule_capacity")).toMatchObject({ status: "hold",
      reason: "capacity_hold: 동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 3시간 + 이 후보 3.4시간 = 8.4시간, 가용 8시간 초과(입찰 자동 철회 없음)" });
    expect([over?.outcome, over?.rank]).toEqual(["hold", null]);
  });
  it("counts the agent's containers against the limit too", () => {
    const boxes = common({ costs: [line("delivery", "time", "post_award", "1", "1", "1"), line("containers", "container", "post_award", "9", "9", "9", "box")] });
    expect(gateOf(normalWith({ complete: true, reason: null, items: [bid] }, { "900": boxes }), "schedule_capacity"))
      .toMatchObject({ status: "hold", reason: expect.stringContaining("컨테이너 11/10 초과") });
  });
  it("holds an unknown Myself container usage instead of counting it as zero (S3)", () => {
    const unknownBoxes = evaluate({ ...input(), inputs: { ...inputs, myself: { ...inputs.myself!,
      commitments: [{ id: "m1", label: "Myself 진행 중 잡", hours: "2", containerUnits: null }] } } }).candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));
    expect(gateOf(unknownBoxes, "schedule_capacity")).toMatchObject({ status: "hold",
      reason: "용량 확인 필요: Myself 약정 m1 컨테이너 사용량 미확인(0으로 대체하지 않음)", next: ["Myself 약정 m1의 컨테이너 수량(사용하지 않으면 0)"] });
    expect([unknownBoxes?.outcome, unknownBoxes?.rank]).toEqual(["hold", null]);
    // An explicit 0 is known: the same commitment with "0" passes at 2/10.
    expect(row(ids.normal)?.capacityScenario).toContain("컨테이너 2/10");
  });
  it("checks the total container usage against the limit even when this candidate uses none (S3)", () => {
    const noBoxes = common({ costs: commonCosts().filter(({ kind }) => kind !== "container") });
    const boxes = common({ costs: [line("delivery", "time", "post_award", "1", "1", "1"), line("containers", "container", "post_award", "3", "3", "3", "box")] });
    const heavy = { ...inputs.myself!, commitments: [{ id: "m1", label: "", hours: "2", containerUnits: "8" }] };
    const candidate = (myself: NonNullable<OperatorInputs["myself"]>, snapshot: EconomicsSnapshot = economics) =>
      evaluate({ ...input({ complete: true, reason: null, items: [bid] }, { [idOf(ids.normal)]: noBoxes, "900": boxes }), inputs: { ...inputs, myself,
        jobs: { ...inputs.jobs, [idOf(ids.normal)]: noBoxes, "900": boxes } }, economics: snapshot }).candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));
    expect(gateOf(candidate(heavy), "schedule_capacity")).toMatchObject({ status: "hold", reason: expect.stringContaining("컨테이너 11/10 초과") });
    expect(gateOf(candidate(heavy, { ...economics, containerLimit: null }), "schedule_capacity"))
      .toMatchObject({ status: "hold", reason: "용량 확인 필요: 컨테이너 한도 설정 없음" });
    expect(gateOf(candidate({ ...heavy, commitments: [{ id: "m1", label: "", hours: "2", containerUnits: null }] }), "schedule_capacity"))
      .toMatchObject({ status: "hold", reason: "용량 확인 필요: Myself 약정 m1 컨테이너 사용량 미확인(0으로 대체하지 않음)" });
    expect(candidate(inputs.myself!)).toMatchObject({ outcome: "pass",
      capacityScenario: "동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 1시간 + 이 후보 3.4시간 = 6.4시간, 가용 8시간 · 컨테이너 3/10" });
  });
  it("holds when a pending bid has no post-award time estimate", () => {
    expect(gateOf(normalWith({ complete: true, reason: null, items: [bid] }), "schedule_capacity"))
      .toMatchObject({ status: "hold", reason: "용량 확인 필요: 에이전트 입찰 900 작업 시간 미확인" });
    expect(gateOf(normalWith({ complete: true, reason: null, items: [assignment] }, { "901": common({ costs: [line("delivery", "time", "post_award", "1", "1", null)] }) }), "schedule_capacity"))
      .toMatchObject({ status: "hold", reason: "용량 확인 필요: 에이전트 배정 901 작업 시간 미확인" });
  });
  it("holds when a pending bid's selection timing or delivery SLA is unknown (S2)", () => {
    const sample = input({ complete: true, reason: null, items: [bid] }, { "900": delivery("1") });
    const { "900": _known, ...unknownTiming } = sample.judgments;
    const held = evaluate({ ...sample, judgments: unknownTiming }).candidates.public.find(({ jobId }) => jobId === idOf(ids.normal));
    expect(gateOf(held, "schedule_capacity")).toMatchObject({ status: "hold", reason: "용량 확인 필요: 에이전트 입찰 900 선정 시점·납품 SLA 미확인",
      next: ["900의 일정 의미 판정(선정 시점·납품 SLA)"] });
    expect([held?.outcome, held?.rank]).toEqual(["hold", null]);
  });
  it("does not count the candidate's own pending bid twice", () => {
    const own = normalWith({ complete: true, reason: null, items: [{ kind: "bid", ref: "bid-own", jobId: idOf(ids.normal) }] });
    expect([own?.outcome, own?.rank, own?.capacityScenario]).toEqual(["pass", 1,
      "동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 0시간 + 이 후보 3.4시간 = 5.4시간, 가용 8시간 · 컨테이너 2/10"]);
  });
  it("holds every capacity gate when the agent list is stale, unverified, failed or missing", () => {
    for (const workload of [{ complete: false, reason: "입찰 목록이 최신이 아님(stale)", items: [] }, null] as (Workload | null)[]) {
      const held = normalWith(workload as Workload);
      expect(gateOf(held, "schedule_capacity")).toMatchObject({ status: "hold", reason: expect.stringContaining("(capacityComplete=false)") });
      expect(held?.rank).toBeNull();
    }
    expect(gateOf(normalWith({ complete: false, reason: "입찰 목록이 최신이 아님(stale)", items: [] }), "schedule_capacity")?.reason)
      .toBe("용량 확인 필요: 입찰 목록이 최신이 아님(stale)(capacityComplete=false), 일반 마감 없음은 마감 없음이 아님");
  });
  it("keeps the eight case results and ranks with an empty agent list", () => {
    const table = Object.entries(ids).map(([name, index]) => [name, row(index)?.outcome, row(index)?.rank]);
    expect(table.filter(([, outcome]) => outcome === "pass")).toEqual([["normal", "pass", 1], ["competition", "pass", 2]]);
  });
});

describe("agent workload from the poller's last read", () => {
  const scope = (patch: Partial<WorkloadSource["bidScope"]> = {}): WorkloadSource["bidScope"] =>
    ({ scope: "agent", principal: "verified", handle: "illuwa-soft", principalReason: null, result: "ok", key: "ready", lastSuccessAt: 1, stale: false, ...patch });
  const status = (patch: Partial<{ id: string; jobId: string | null; assignmentId: string | null; state: string; group: "action" | "progress" | "finished" }>) => ({
    id: "x", jobId: null, assignmentId: null, title: "", amount: null, bid: null, result: null, state: "pending", group: "progress" as const, round: null, changes: 0,
    testRun: false, autoAcceptAt: null, agentId: null, workspaceId: null, canRework: false, history: [], ...patch,
  });
  const source = (patch: Partial<WorkloadSource> = {}): WorkloadSource => ({
    connection: "connected", lastPollAt: 1, openBids: 1, bidScope: scope(),
    bids: [status({ id: "b1", jobId: "900", state: "pending" }), status({ id: "b2", jobId: "902", state: "rejected", group: "finished" })],
    jobs: [status({ id: "901", jobId: "901", assignmentId: "a1", state: "in_progress" }), status({ id: "903", jobId: "903", assignmentId: "a3", state: "accepted", group: "finished" })],
    ...patch,
  });
  it("takes pending bids and unfinished assignments", () => {
    expect(workloadOf(source())).toEqual({ complete: true, reason: null, items: [
      { kind: "bid", ref: "b1", jobId: "900" }, { kind: "assignment", ref: "a1", jobId: "901" },
    ] });
  });
  it("marks the list incomplete when it cannot be trusted as the whole list", () => {
    const reason = (value: WorkloadSource | null) => workloadOf(value);
    expect(reason(null)).toEqual({ complete: false, reason: "에이전트 입찰·배정 조회 없음", items: [] });
    expect([
      reason(source({ bidScope: scope({ stale: true }) })).reason,
      reason(source({ bidScope: scope({ principal: "needs-check", handle: null, principalReason: "no-evidence" }) })).reason,
      reason(source({ bidScope: scope({ result: "auth-failed" }) })).reason,
      reason(source({ bidScope: scope({ result: "unavailable" }) })).reason,
      reason(source({ bidScope: scope({ key: "locked" }) })).reason,
      reason(source({ openBids: null })).reason,
      reason(source({ connection: "poll-failed" })).reason,
    ]).toEqual(["입찰 목록이 최신이 아님(stale)", "에이전트 명의 미검증", "입찰 목록 조회 401/403", "입찰 목록 조회 실패", "에이전트 키를 읽지 못함",
      "입찰 목록 불완전(상태 불명 또는 일부만 수신)", "확정 배정 조회 실패"]);
  });
});

describe("ranking order", () => {
  const economics: EconomicsSnapshot = { hourlyRate: "1", costTableVersion: "v", availableHours: "100", containerLimit: null, sha256: "x", rates: [] };
  const costs = (low: string, base: string, high: string): CostLine[] => [
    { id: "t", kind: "time", phase: "post_award", rateId: null, label: "", low: "1", base: "1", high: "1" },
    { id: "o", kind: "other", phase: "post_award", rateId: null, label: "", low, base, high }];
  const lane = (id: string, choice: string): SemanticJudgment => ({ gateId: "lane", choice, source: "manual", confidence: null, reason: "", evidenceHash: id, at: "2026-12-06T00:00:00Z" });
  function ranked(entries: { index: number; amount: string; cost: [string, string, string]; lane?: string; buyer?: boolean; followup?: string }[]) {
    const jobs = entries.map(({ index }) => job(index));
    const idOf = (index: number) => String(job(index).jobId);
    const result = evaluate({
      run: run(jobs), evaluatedAt: "2026-12-07T00:00:00.000Z", criteria: null, economics, policy: RECOMMENDATION_POLICY,
      workload: { complete: true, reason: null, items: [] },
      inputs: { revision: "1", myself: { commitments: [], complete: true, confirmedAt: "2026-12-06T00:00:00Z" },
        jobs: Object.fromEntries(entries.map((entry) => [idOf(entry.index), { amount: entry.amount, amountSource: "proposed" as const, costs: costs(...entry.cost), competition: null,
          buyerHistory: entry.buyer ? { completed: 3, paid: 3, openDisputes: 0, source: "구매자 내역", checkedAt: "2026-12-06T00:00:00Z" } : null }])) },
      judgments: Object.fromEntries(entries.map((entry) => [idOf(entry.index), [...confirmed(idOf(entry.index)), lane(idOf(entry.index), entry.lane ?? "one_off"),
        ...(entry.followup ? [{ ...lane(idOf(entry.index), entry.followup), gateId: "followup" as const }] : [])]])),
    });
    return result.candidates.public.map((row) => [row.jobId.slice(-3), row.lane, row.rank, row.overlappingRangeWarning, row.tieNote ?? null]);
  }
  it("orders by N_low, then N_base, per lane, and marks only overlapping neighbours", () => {
    expect(ranked([
      { index: 201, amount: "100", cost: ["10", "20", "30"] }, // N 64..84, base 74
      { index: 202, amount: "100", cost: ["10", "10", "30"] }, // N 64..84, base 84
      { index: 203, amount: "200", cost: ["10", "10", "10"] }, // N 179..179
      { index: 204, amount: "100", cost: ["1", "1", "1"], lane: "operated" },
    ])).toEqual([
      ["203", "one_off", 1, false, null],
      ["202", "one_off", 2, true, null],
      ["201", "one_off", 3, true, "N_low 동률, N_base가 높은 후보 우선"],
      ["204", "operated", 1, false, null],
    ]);
  });
  it("breaks a money tie by buyer history before competition, then follow-up strength, then jobId", () => {
    expect(ranked([
      { index: 301, amount: "10", cost: ["1", "1", "1"] },
      { index: 302, amount: "10", cost: ["1", "1", "1"], followup: "strong" },
      { index: 303, amount: "10", cost: ["1", "1", "1"], buyer: true },
      { index: 304, amount: "10", cost: ["1", "1", "1"] },
    ]).map((entry) => [entry[0], entry[4]])).toEqual([
      ["303", null],
      ["302", "실수령 동률, 확인된 긍정 구매 이력 우선"],
      ["301", "실수령·구매 이력·경쟁 동률, 후속 강도 순"],
      ["304", "모든 기준 동률, jobId 오름차순"],
    ]);
  });
  it("holds a passing row with no lane judgment instead of ranking it", () => {
    const evaluation = evaluate({
      run: run([job(501)]), evaluatedAt: "2026-12-07T00:00:00.000Z", criteria: null, economics, policy: RECOMMENDATION_POLICY,
      workload: { complete: true, reason: null, items: [] },
      inputs: { revision: "1", myself: { commitments: [], complete: true, confirmedAt: "t" },
        jobs: { [String(job(501).jobId)]: { amount: "10", amountSource: "proposed", costs: costs("1", "1", "1"), competition: null, buyerHistory: null } } },
      judgments: { [String(job(501).jobId)]: confirmed(String(job(501).jobId)) },
    });
    const [only] = evaluation.candidates.public;
    expect([only?.outcome, only?.rank, only?.lane, only?.netLow]).toEqual(["hold", null, null, "7.5"]);
    expect(gateOf(only, "economics")).toMatchObject({ status: "hold", next: ["lane 판정"], reason: expect.stringContaining("lane 미분류:") });
  });
  it("lets a weak follow-up never outrank a higher net payout", () => {
    expect(ranked([
      { index: 401, amount: "10", cost: ["1", "1", "1"], followup: "strong" },
      { index: 402, amount: "11", cost: ["1", "1", "1"] },
    ]).map((entry) => entry[0])).toEqual(["402", "401"]);
  });
});
