import { describe, expect, it } from "vitest";
import type { Candidate, Evaluation, RunMeta } from "../shared/recommendation";
import { RECOMMENDATION_POLICY } from "../shared/recommendation";
import { budgetText, EMPTY_RUN_NOTE, errorLabel, gateLabel, headline, outcomeLabel, partialLabel, runLines, sections, sourceLabel } from "./recommendation-view";

const row = (patch: Partial<Candidate>): Candidate => ({
  jobId: "job-1", title: "작업", visibility: "public", jobKind: "standard", jobStatus: "open", budgetAmount: "50", budgetToken: "USDC",
  outcome: "hold", lane: null, gateResults: [], missing: [], amountSource: null, A: null, costLow: null, costBase: null, costHigh: null,
  netLow: null, netBase: null, netHigh: null, competition: "unknown", buyerHistory: "unknown", followup: "unknown", capacityScenario: null,
  decisionRecord: [], sortKey: null, rank: null, overlappingRangeWarning: false, ...patch,
});

describe("recommendation labels", () => {
  it("maps each outcome to its Korean label and theme status token", () => {
    expect([outcomeLabel("pass"), outcomeLabel("hold"), outcomeLabel("exclude")]).toEqual([
      { label: "통과", color: "statusSuccess" }, { label: "보류", color: "statusWarning" }, { label: "제외", color: "statusDanger" },
    ]);
  });
  it("names gates and sources", () => {
    expect(gateLabel("currency")).toBe("통화");
    expect(gateLabel("economics")).toBe("경제성");
    expect([sourceLabel("structured"), sourceLabel("policy"), sourceLabel("judgment:manual"), sourceLabel("judgment:router")])
      .toEqual(["보드 필드", "정책", "저장된 판정(운영자 입력)", "저장된 판정(판정 라우터)"]);
  });
  it("shows a partial run with its reasons and a complete one as such", () => {
    expect(partialLabel({ complete: true, partialReasons: [] })).toBe("전체 수집");
    expect(partialLabel({ complete: false, partialReasons: ["repeated_page", "page_limit"] })).toBe("부분 수집 · 반복 페이지, 페이지 상한 도달");
    expect(partialLabel({ complete: false, partialReasons: ["http_error"] })).toBe("부분 수집 · HTTP 오류");
  });
  it("shows the run id, GET pages and failures, raw hash and versions", () => {
    const run: RunMeta = {
      runId: "12345678-aaaa-4aaa-8aaa-aaaaaaaaaaaa", startedAt: "2026-12-07T00:00:00.000Z", finishedAt: "2026-12-07T00:00:05.000Z", caller: "agent-token",
      complete: false, partialReasons: ["http_error"], contentHash: "abcdef0123456789".repeat(4), policyVersion: "recommendation-v1", gateTableVersion: "recommendation-v1.gates.1",
      costTableVersion: "recommendation-v1.costs.1", criteria: null,
      pages: [
        { url: "u0", query: {}, offset: 0, status: 200, sha256: "x", marketError: null, jobs: 100, error: null, fetchedAt: "t" },
        { url: "u1", query: {}, offset: 100, status: 503, sha256: null, marketError: { code: "busy", requestId: null }, jobs: null, error: "http_503", fetchedAt: "t" },
      ], jobs: 100,
    };
    const [first, second, third, fourth] = runLines(run);
    expect(first).toMatch(/^run 12345678 · 조회 /);
    expect(second).toBe("부분 수집 · HTTP 오류 · GET 2페이지 · 잡 100건 · 실패 offset 100: 503(busy)");
    expect(third).toBe("원문 hash abcdef012345 · 정책 recommendation-v1 · 판정표 recommendation-v1.gates.1");
    expect(fourth).toBe("비용표 recommendation-v1.costs.1 · 기준 스냅샷 없음");
    expect(runLines({ ...run, criteria: { revision: "r7", sha256: "c".repeat(64) } })[3]).toBe("비용표 recommendation-v1.costs.1 · 기준 r7(cccccccccccc)");
  });
  it("shows a missing budget as absent with a reason, never as zero", () => {
    expect(budgetText({ budgetAmount: null, budgetToken: "USDC" })).toBe("예산 없음(보드 응답에 없음)");
    expect(budgetText({ budgetAmount: "50", budgetToken: null })).toBe("예산 50 통화 없음");
  });
  it("leads a row with the gate that decided it", () => {
    const gates: Candidate["gateResults"] = [
      { id: "currency", status: "exclude", source: "structured", reason: "USDC가 아닌 통화(USD): 순수령 계산으로 우회 불가", next: [] },
      { id: "economics", status: "hold", source: "policy", reason: "제안 예정액(A) 필요", next: ["제안 예정액 A와 출처"] },
    ];
    expect(headline(row({ outcome: "exclude", gateResults: gates }))).toBe("통화: USDC가 아닌 통화(USD): 순수령 계산으로 우회 불가");
    expect(headline(row({ outcome: "hold", gateResults: gates }))).toBe("경제성: 제안 예정액(A) 필요");
  });
  it("states the refresh period from the policy constant", () => {
    expect(EMPTY_RUN_NOTE).toContain(`${RECOMMENDATION_POLICY.refreshMs / 60_000}분마다`);
  });
  it("keeps the previous run on show when collection fails", () => {
    expect(errorLabel(null)).toBeNull();
    expect(errorLabel("vault-locked")).toContain("이전 run을 표시합니다");
  });
});

describe("recommendation sections", () => {
  it("groups public candidates by outcome and keeps private and quote items apart", () => {
    const evaluation: Evaluation = {
      policyVersion: "recommendation-v1", gateTableVersion: "g", criteria: null, inputHash: "i", outputHash: "o", evaluatedAt: "t",
      counts: { pass: 0, hold: 1, exclude: 1 },
      candidates: {
        public: [row({ jobId: "a" }), row({ jobId: "b", outcome: "exclude" })],
        private: [row({ jobId: "c", visibility: "private" })],
        quote: [],
      },
    };
    expect(sections(evaluation).map(({ key, title, color, rows }) => [key, title, color, rows.map(({ jobId }) => jobId)])).toEqual([
      ["public:pass", "공개 표준 후보 · 통과 0", "statusSuccess", []],
      ["public:hold", "공개 표준 후보 · 보류 1", "statusWarning", ["a"]],
      ["public:exclude", "공개 표준 후보 · 제외 1", "statusDanger", ["b"]],
      ["private", "비공개 에이전트 가시성 항목 1", null, ["c"]],
    ]);
  });
});
