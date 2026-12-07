import { describe, expect, it } from "vitest";
import type { ApprovalTerms, RefusalCode } from "../../shared/approval";
import type { ResearchResult } from "../../shared/research-status";
import type { BindingRecord } from "../binding";
import { job } from "../fixtures/fake-market";
import type { StoredBundle } from "../research/bundle";
import { resultHashOf } from "../research/result";
import { buildCandidate, type CandidateSource, type Candidate } from "./candidate";
import { sha256Text } from "./payload";

const NOW = new Date("2026-12-07T01:00:00.000Z");
const JOB = job(3);
const jobId = JOB.jobId as string;
const AGENT = "11111111-1111-4111-8111-111111111111";

// A synthetic bundle with only the fields the candidate reads; the service test uses a real one.
const bundle = {
  bundleHash: "b".repeat(64),
  job: { jobId, sha256: "d".repeat(64) },
  recommendation: { runId: "run-1", runContentHash: "e".repeat(64), policyVersion: "p1", gateTableVersion: "g1", costTableVersion: "t1", candidate: { outcome: "bid", lane: "standard" } },
  economics: {
    amount: "30", amountSource: "proposed", costs: [], costLow: "2", costBase: "3", costHigh: "4", netLow: "24.5", netBase: "25.5", netHigh: "26.5",
    settings: { costTableVersion: "t1", sha256: "f".repeat(64) }, runSettingsSha256: null, inputsRevision: 1,
  },
  capacity: { myself: { commitments: [], complete: true, confirmedAt: "2026-12-06T00:00:00.000Z" } },
  criteria: { criteriaHash: "c".repeat(64) },
} as unknown as StoredBundle;

const sealed = (document: Omit<ResearchResult, "resultHash"> & { resultHash?: string }): ResearchResult => {
  const { resultHash: _old, ...content } = document;
  return { ...content, resultHash: resultHashOf(content) } as ResearchResult;
};

const result: ResearchResult = sealed({
  schema: "research-result-v1", requestId: "a".repeat(64), attemptId: "attempt-1", inputHash: "b".repeat(64), commit: "a".repeat(40), scope: null,
  status: "ready_draft", proposalDraft: { text: "합성 제안서 초안\n둘째 줄", checks: [] }, evidence: [], checkedAndFine: [], rejectedHypotheses: [],
  cost: { incurred: "1", reserved: "0", remaining: "2", low: null, base: null, high: null, units: "USDC", rateVersion: "t1" },
  netLow: null, netBase: null, netHigh: null, checkpoint: null, unknowns: ["나머지 1건"], nextEvidence: [],
} as unknown as ResearchResult);

const binding: BindingRecord = {
  version: 1, account: "illuwa-soft", credentialBindingId: "22222222-2222-4222-8222-222222222222", status: "verified", reason: null, trigger: "first-check",
  agentId: AGENT, handle: "illuwa-agent", evidence: [], verifiedAt: 1, checkedAt: 1, boundAgentId: AGENT, boundHandle: "illuwa-agent",
};

const terms: ApprovalTerms = { slaSeconds: 86_400, verifiableOffered: false };

function source(patch: Partial<CandidateSource> = {}): CandidateSource {
  return { research: { claimKey: "a".repeat(64), attemptId: "attempt-1", result, bundle }, binding, job: { ok: true, job: JOB, rawSha256: "0".repeat(64) }, terms, now: NOW, ...patch };
}
function built(patch: Partial<CandidateSource> = {}): Candidate {
  const output = buildCandidate(source(patch));
  if (!output.ok) throw new Error(JSON.stringify(output.reasons));
  return output.candidate;
}
function codes(patch: Partial<CandidateSource> = {}): RefusalCode[] {
  const output = buildCandidate(source(patch));
  if (output.ok) throw new Error("expected a refusal");
  return output.reasons.map((reason) => reason.code);
}
const withTerms = (patch: Partial<ApprovalTerms>) => ({ terms: { ...terms, ...patch } });
const withJob = (patch: Record<string, unknown>) => ({ job: { ok: true as const, job: { ...JOB, ...patch }, rawSha256: "1".repeat(64) } });
const withResult = (patch: Partial<ResearchResult>) => ({ research: { claimKey: "a".repeat(64), attemptId: "attempt-1", result: sealed({ ...result, ...patch }), bundle } });

describe("approved-bid-v1 candidate", () => {
  it("fixes the request, the principal, the research hashes and the money in decimal strings", () => {
    const candidate = built();
    expect(candidate.request).toEqual({ method: "POST", path: `jobs/${jobId}/bids`, bodySha256: sha256Text(candidate.wireBody) });
    expect(JSON.parse(candidate.wireBody)).toEqual({ amount: "30", proposal: result.proposalDraft!.text, slaSeconds: 86_400, verifiableOffered: false, agentId: AGENT });
    expect(candidate.preview).toMatchObject({ amount: "30", inputsAmount: "30", fee: "1.5", payout: "28.5", quote: false, validUntil: { state: "omitted" },
      principal: { agentId: AGENT, handle: "illuwa-agent", credentialBindingId: binding.credentialBindingId }, myselfConfirmedAt: "2026-12-06T00:00:00.000Z" });
    expect(candidate.content).toMatchObject({
      research: { inputHash: "b".repeat(64), resultHash: result.resultHash, attemptId: "attempt-1" },
      principal: { credentialBindingId: binding.credentialBindingId },
      bid: { agentId: { state: "value", value: AGENT }, asSelf: { state: "omitted" }, handle: { state: "omitted" } },
      request: candidate.request, snapshots: candidate.snapshots,
    });
    expect(candidate.payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives the same payload hash for the same inputs, whatever the preparation time or a later identity re-check", () => {
    const first = built();
    expect(built({ now: new Date(NOW.getTime() + 3_600_000) }).payloadHash).toBe(first.payloadHash);
    expect(built({ binding: { ...binding, verifiedAt: 99, checkedAt: 99, trigger: "retry" } }).payloadHash).toBe(first.payloadHash);
    expect(built({ terms: { ...terms } }).payloadHash).toBe(first.payloadHash);
  });

  it("changes the payload hash when any bound field changes", () => {
    const base = built().payloadHash;
    const changed = [
      built(withTerms({ slaSeconds: 86_401 })),
      built(withTerms({ verifiableOffered: true })),
      built(withResult({ proposalDraft: { text: `${result.proposalDraft!.text} `, checks: [] } })),
      built(withResult({ unknowns: ["다른 미확인"] })),
      built({ binding: { ...binding, credentialBindingId: "33333333-3333-4333-8333-333333333333" } }),
      built(withJob({ title: "공고 제목 변경" })),
      built(withJob({ description: `${JOB.description as string}\n추가 조건` })),
      built(withJob({ entriesCloseAt: "2026-12-20T00:00:00Z" })),
    ].map((candidate) => candidate.payloadHash);
    expect(new Set([base, ...changed]).size).toBe(changed.length + 1);
  });

  it("keeps the payload hash when only volatile job fields change, and records the raw body hash outside it", () => {
    const first = built();
    const volatile = built(withJob({ updatedAt: "2026-12-07T05:00:00Z", currentMaxSlots: 3, creator: { displayName: "다른 표시명" } }));
    expect(volatile.payloadHash).toBe(first.payloadHash);
    expect(volatile.jobRawSha256).toBe("1".repeat(64));
    expect(first.jobRawSha256).toBe("0".repeat(64));
    expect(first.content.job).toMatchObject({ titleSha256: sha256Text(JOB.title as string), descriptionSha256: sha256Text(JOB.description as string) });
    expect(first.content.job).not.toHaveProperty("snapshotSha256");
  });

  it("normalizes an amount equal to A and refuses one that only rounding would make valid", () => {
    expect(built(withTerms({ amount: " 30.00 " })).preview.amount).toBe("30");
    expect(codes(withTerms({ amount: "3e1" }))).toEqual(["amount_invalid"]);
    expect(codes(withTerms({ amount: "30.0000001" }))).toEqual(["amount_invalid"]);
    expect(codes(withTerms({ amount: "-30" }))).toEqual(["amount_invalid"]);
    expect(codes(withTerms({ amount: "30.5" }))).toEqual(["amount_not_inputs"]);
  });
});

describe("refusals", () => {
  it("refuses a non-USDC job", () => {
    expect(codes(withJob({ budgetToken: "NEAR" }))).toEqual(["not_usdc"]);
  });

  it("refuses without a verified identity", () => {
    expect(codes({ binding: { ...binding, status: "needs-check", reason: "evidence-mismatch" } })).toEqual(["identity_needs_check"]);
    expect(codes({ binding: null })).toEqual(["identity_needs_check"]);
  });

  it("refuses asSelf, a handle and another agent id", () => {
    expect(codes(withTerms({ asSelf: true }))).toEqual(["principal_not_self"]);
    expect(codes(withTerms({ handle: "someone" }))).toEqual(["principal_not_self"]);
    expect(codes(withTerms({ agentId: "44444444-4444-4444-8444-444444444444" }))).toEqual(["principal_not_self"]);
    expect(built(withTerms({ agentId: AGENT, asSelf: false })).preview.principal.agentId).toBe(AGENT);
  });

  it("refuses an SLA outside the range of the job kind", () => {
    for (const slaSeconds of [86_399, 2_592_001, 86_400.5, 600]) expect(codes(withTerms({ slaSeconds }))).toEqual(["sla_out_of_range"]);
    expect(built(withTerms({ slaSeconds: 2_592_000 })).preview.slaSeconds).toBe(2_592_000);
    const quote = { ...withJob({ jobKind: "quote" }), ...withTerms({ validUntil: "2026-12-10T00:00:00Z" }) };
    expect(built({ ...quote, ...withTerms({ slaSeconds: 600, validUntil: "2026-12-10T00:00:00Z" }) }).preview.slaSeconds).toBe(600);
    expect(codes({ ...quote, ...withTerms({ slaSeconds: 599, validUntil: "2026-12-10T00:00:00Z" }) })).toEqual(["sla_out_of_range"]);
  });

  it("refuses quote fields on a non-quote job and checks validUntil on a quote", () => {
    expect(codes(withTerms({ validUntil: "2026-12-10T00:00:00Z" }))).toEqual(["quote_fields_on_non_quote"]);
    const quote = withJob({ quoteState: "requested" });
    expect(codes(quote)).toEqual(["quote_valid_until_missing"]);
    for (const validUntil of ["2026-12-10T00:00:00+09:00", "2026-12-07T00:59:59Z", "2026-12-21T01:00:01Z", "내일"]) {
      expect(codes({ ...quote, ...withTerms({ validUntil }) })).toEqual(["quote_valid_until_invalid"]);
    }
    const accepted = built({ ...quote, ...withTerms({ validUntil: "2026-12-21T01:00:00Z" }) });
    expect(JSON.parse(accepted.wireBody).validUntil).toBe("2026-12-21T01:00:00Z");
    expect(accepted.preview.validUntil).toEqual({ state: "value", value: "2026-12-21T01:00:00Z" });
  });

  it("refuses a registered result whose hash or input no longer matches, before anything else", () => {
    const tampered = { ...result, unknowns: ["바뀐 내용"] };
    const output = buildCandidate(source({ research: { claimKey: "a".repeat(64), attemptId: "attempt-1", result: tampered, bundle }, binding: null }));
    expect(output).toEqual({ ok: false, reasons: [{ code: "research_mismatch", detail: "조사 결과 내용이 resultHash와 맞지 않습니다" }] });
    expect(codes(withResult({ inputHash: "7".repeat(64) }))).toEqual(["research_mismatch"]);
  });

  it("explains a missing identity check and an amount other than A in operator terms", () => {
    const missing = buildCandidate(source({ binding: null }));
    expect(missing.ok ? null : missing.reasons).toEqual([{ code: "identity_needs_check", detail: "데몬 시작 뒤 첫 명의 확인 전입니다(대시보드 새로고침 후 다시 시도)" }]);
    const other = buildCandidate(source(withTerms({ amount: "31" })));
    expect(other.ok ? null : other.reasons).toEqual([{ code: "amount_not_inputs",
      detail: "제안 금액 31가 조사 당시 제안 예정액(A) 30(출처 proposed)와 다릅니다. 다른 금액은 운영 입력 수정 뒤 새 조사가 필요합니다" }]);
  });

  it("refuses a result that is not a ready draft, an unreadable job and another job", () => {
    expect(codes(withResult({ status: "partial" }))).toEqual(["research_not_ready"]);
    expect(codes(withResult({ proposalDraft: null }))).toEqual(["research_not_ready"]);
    expect(codes({ job: { ok: false, detail: "잡 조회 HTTP 503" } })).toEqual(["job_unavailable"]);
    expect(codes(withJob({ jobId: "other" }))).toEqual(["job_mismatch"]);
  });

  it("lists every reason at once", () => {
    expect(codes({ binding: null, ...withJob({ budgetToken: "NEAR" }), terms: { slaSeconds: 1, verifiableOffered: false, amount: "1e3", asSelf: true, validUntil: "2026-12-10T00:00:00Z" } }))
      .toEqual(["identity_needs_check", "principal_not_self", "not_usdc", "amount_invalid", "sla_out_of_range", "quote_fields_on_non_quote"]);
  });
});
