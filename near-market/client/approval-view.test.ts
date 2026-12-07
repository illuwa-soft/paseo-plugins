import { describe, expect, it } from "vitest";
import { refusalCodes, type ApprovalPrepareResult } from "../shared/approval";
import { APPROVAL_NOTE, canPrepare, DEFAULT_FORM, prepareMessage, previewLines, refusalLabel, refusalLines, SLA_HINT, slaText, termsOf } from "./approval-view";

const prepared: Extract<ApprovalPrepareResult, { status: "prepared" }> = {
  status: "prepared", approvalId: "f".repeat(32), revision: 2, payloadHash: "a".repeat(64), created: true, preparedAt: "2026-12-07T01:00:00.000Z",
  request: { method: "POST", path: "jobs/job-1/bids", bodySha256: "b".repeat(64) },
  snapshots: { displaySha256: "c".repeat(64), evidenceSha256: "d".repeat(64) },
  preview: {
    jobId: "job-1", title: "합성 공고", description: null, jobKind: "standard", jobStatus: "open", quote: false,
    budgetAmount: "50", budgetToken: "USDC", requiresVerifiable: true, minBuilderVerification: "none", entriesCloseAt: "2026-12-09T00:00:00Z", quoteDeadlineAt: null,
    principal: { agentId: "agent-1", handle: "illuwa-agent", credentialBindingId: "22222222-2222-4222-8222-222222222222" },
    amount: "30", inputsAmount: "30", fee: "1.5", payout: "28.5",
    costLow: "2", costBase: "3", costHigh: null, netLow: "24.5", netBase: "25.5", netHigh: null,
    slaSeconds: 90_000, verifiableOffered: false, validUntil: { state: "omitted" }, proposal: "초안\r\n  끝",
    research: { claimKey: "e".repeat(64), attemptId: "attempt-1", resultHash: "9".repeat(64), commit: null, evidenceCount: 2, unknowns: ["나머지 1건"] },
    costTableVersion: "t1", myselfConfirmedAt: null,
  },
};

describe("wording", () => {
  it("labels every refusal code in Korean and lists each reason with its detail", () => {
    for (const code of refusalCodes) expect(refusalLabel(code)).toMatch(/[가-힣]/);
    expect(refusalLabel("candidate_store_corrupt")).toBe("저장된 승인 후보 파일 손상");
    expect(refusalLabel("research_mismatch")).toBe("조사 결과 해시 불일치");
    const refused: ApprovalPrepareResult = { status: "refused", reasons: [{ code: "not_usdc", detail: "공고 통화 NEAR" }, { code: "identity_needs_check", detail: "명의 확인 기록 없음" }] };
    expect(prepareMessage(refused)).toEqual({ text: "승인 후보를 만들지 않았습니다: USDC 공고가 아님, 에이전트 명의 확인 필요", color: "statusDanger" });
    expect(refusalLines(refused)).toEqual([
      { text: "USDC 공고가 아님: 공고 통화 NEAR", tone: "statusDanger" },
      { text: "에이전트 명의 확인 필요: 명의 확인 기록 없음", tone: "statusDanger" },
    ]);
    expect(refusalLines(prepared)).toEqual([]);
  });

  it("says a stored candidate is not an approval, and that an unchanged one is kept", () => {
    expect(prepareMessage(prepared)).toEqual({ text: "승인 후보 r2을 저장했습니다(승인 아님).", color: "statusSuccess" });
    expect(prepareMessage({ ...prepared, created: false })).toEqual({ text: "내용이 같아 기존 승인 후보 r2을 그대로 둡니다.", color: "foregroundMuted" });
    expect(prepareMessage({ status: "unknown-profile" }).color).toBe("statusDanger");
    expect(APPROVAL_NOTE).toContain("승인·nonce 발급·입찰 제출은 이 화면에 없습니다");
  });

  it("writes SLA seconds as days, hours and minutes with the exact seconds", () => {
    expect(slaText(86_400)).toBe("1일 (86400초)");
    expect(slaText(90_060)).toBe("1일 1시간 1분 (90060초)");
    expect(slaText(600)).toBe("10분 (600초)");
    expect(slaText(30)).toBe("0분 (30초)");
    expect(SLA_HINT).toBe("일반 1일 (86400초)~30일 (2592000초), quote 10분 (600초)~30일 (2592000초)");
  });

  it("shows the preview read-only, with warnings for an unmet verifiable requirement, unknowns and a missing Myself check", () => {
    const lines = previewLines(prepared);
    expect(lines.map((line) => line.text)).toEqual([
      "합성 공고 · standard · open",
      "공고 예산 50 USDC",
      "응모 마감 2026-12-09T00:00:00Z",
      "quote 마감 없음",
      "입찰 명의 illuwa-agent (agentId agent-1) · 키 바인딩 22222222-222",
      "제안 금액 30 USDC · 수수료 5% 1.5 USDC · 실수령 하한 28.5 USDC",
      "비용 2 USDC / 3 USDC / 미확인 · 순수익 24.5 USDC / 25.5 USDC / 미확인 (낮음/기준/높음, 단가표 t1)",
      "SLA 1일 1시간 (90000초) · 검증 가능 결과 미제공",
      `조사 결과 ${"9".repeat(12)} · 근거 2건`,
      "Myself 입찰 확인 시각 없음",
      `payloadHash ${"a".repeat(64)} · POST jobs/job-1/bids`,
      "공고가 검증 가능 결과를 요구하지만 미제공으로 설정했습니다.",
      "미확인 1건: 나머지 1건",
    ]);
    expect(lines.filter((line) => line.tone === "statusWarning")).toHaveLength(3);
    const quote = previewLines({ ...prepared, preview: { ...prepared.preview, quote: true, validUntil: { state: "value", value: "2026-12-10T00:00:00Z" }, quoteDeadlineAt: "2026-12-08T12:00:00Z", myselfConfirmedAt: "2026-12-06T09:30:00.000Z" } });
    expect(quote[0]!.text).toBe("합성 공고 · standard (quote) · open");
    expect(quote[3]!.text).toBe("quote 마감 2026-12-08T12:00:00Z");
    expect(quote[7]!.text).toBe("SLA 1일 1시간 (90000초) · 검증 가능 결과 미제공 · quote 유효 기한 2026-12-10T00:00:00Z");
    expect(quote[9]).toEqual({ text: "Myself 입찰 확인 2026-12-06 09:30", tone: "foregroundMuted" });
  });
});

describe("state mapping", () => {
  it("offers preparation only for a ready_draft result", () => {
    const result = { status: "ready_draft" } as never;
    expect(canPrepare({ state: "result", result })).toBe(true);
    expect(canPrepare({ state: "result", result: { status: "partial" } as never })).toBe(false);
    expect(canPrepare({ state: "running", result: null })).toBe(false);
    expect(canPrepare({ state: "result", result: null })).toBe(false);
  });

  it("sends a blank amount and validUntil as absent and keeps the amount text unrounded", () => {
    expect(termsOf(DEFAULT_FORM)).toEqual({ ok: true, terms: { slaSeconds: 86_400, verifiableOffered: false } });
    expect(termsOf({ amount: " 30.0000001 ", slaSeconds: "600", verifiableOffered: true, validUntil: "2026-12-10T00:00:00Z" }))
      .toEqual({ ok: true, terms: { amount: "30.0000001", slaSeconds: 600, verifiableOffered: true, validUntil: "2026-12-10T00:00:00Z" } });
    for (const slaSeconds of ["", "1.5", "1e5", "-1", "하루"]) expect(termsOf({ ...DEFAULT_FORM, slaSeconds })).toEqual({ ok: false, error: "SLA는 초 단위 정수로 입력하세요." });
  });
});
