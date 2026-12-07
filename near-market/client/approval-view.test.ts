import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { approveRefusalCodes, expiryBases, refusalCodes, staleReasons, type ApprovalPrepareResult, type ApprovalView } from "../shared/approval";
import {
  APPROVAL_NOTE, approvalStatusLines, approveLines, approveRefusalLabel, approveRequestOf, canPrepare, DEFAULT_FORM, expiryBasisLabel, newConnectionId,
  prepareMessage, previewLines, reentryLine, refusalLabel, refusalLines, SLA_HINT, slaText, staleLabel, termsOf,
} from "./approval-view";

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
  nonce: { value: "n".repeat(43), expiresAt: "2026-12-07T01:10:00.000Z" },
  approval: null,
  ledgerReadable: true,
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
    expect(APPROVAL_NOTE).toContain("금액과 @handle을 다시 입력하고");
    expect(APPROVAL_NOTE).toContain("기본으로 꺼져 있습니다");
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

const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const view: ApprovalView = {
  eventId: "33333333-3333-4333-8333-333333333333", approvalId: "f".repeat(32), revision: 2, payloadHash: "a".repeat(64),
  approvedAt: "2026-12-07T01:00:00.000Z", expiresAt: "2026-12-07T01:10:00.000Z", expiresBy: "ttl", approverId: "host-1/conn-1", state: "approved", staleReasons: [],
};
const APPROVER_LINE = { text: "r2 승인 2026-12-07 01:00 UTC · 승인자 host-1/conn-1(클라이언트가 보낸 값, 검증된 개인 식별 아님)", tone: "foregroundMuted" };

describe("approval record (#77)", () => {
  it("labels every approve refusal, stale reason and expiry basis in Korean", () => {
    for (const code of approveRefusalCodes) expect(approveRefusalLabel(code)).toMatch(/[가-힣]/);
    for (const reason of staleReasons) expect(staleLabel(reason)).toMatch(/[가-힣]/);
    for (const basis of expiryBases) expect(expiryBasisLabel(basis)).toMatch(/[가-힣]/);
    expect(expiryBasisLabel("ttl")).toBe("승인 후 10분");
  });

  it("shows the approval state and expiry, and never extends an approval past its expiry", () => {
    expect(approvalStatusLines(null, new Date(T0))).toEqual([{ text: "승인 기록 없음 · 아래에서 금액과 @handle을 다시 입력해 승인하세요.", tone: "foregroundMuted" }]);
    expect(approvalStatusLines(view, new Date(T0 + 61_000))).toEqual([
      { text: "승인됨 · 만료 2026-12-07 01:10 UTC (승인 후 10분, 약 9분 남음) · 아직 제출하지 않았습니다", tone: "statusSuccess" }, APPROVER_LINE,
    ]);
    const expired = [{ text: "승인 만료 2026-12-07 01:10 UTC (승인 후 10분). 다시 승인해야 합니다.", tone: "statusWarning" }, APPROVER_LINE];
    expect(approvalStatusLines({ ...view, state: "expired" }, new Date(T0))).toEqual(expired);
    // The server said approved, but the client clock is already past the expiry.
    expect(approvalStatusLines(view, new Date(T0 + 10 * 60_000))).toEqual(expired);
    expect(approvalStatusLines(view, new Date(Number.NaN))).toEqual(expired);
    // A job that states no entries close says so; an unknown one (not passed) adds nothing.
    expect(approvalStatusLines(view, new Date(T0 + 61_000), null)[0]).toEqual({ text: "승인됨 · 만료 2026-12-07 01:10 UTC (승인 후 10분, 약 9분 남음) · 응모 마감 없음(공고에 없음) · 아직 제출하지 않았습니다", tone: "statusSuccess" });
    expect(approvalStatusLines({ ...view, state: "expired" }, new Date(T0), null)[0]!.text).toBe("승인 만료 2026-12-07 01:10 UTC (승인 후 10분). 다시 승인해야 합니다. · 응모 마감 없음(공고에 없음)");
    expect(approvalStatusLines(view, new Date(T0 + 61_000), "2026-12-09T00:00:00Z")).toEqual(approvalStatusLines(view, new Date(T0 + 61_000)));
    expect(approvalStatusLines({ ...view, state: "stale", staleReasons: ["revision_changed", "credential_changed"] }, new Date(T0))).toEqual([
      { text: "이전 승인 무효(stale): 승인 뒤 내용이 바뀌어 새 revision이 생김, 키 교체 또는 데몬 재시작 뒤 명의 재확인. 다시 쓰지 않으며 새 revision을 다시 승인해야 합니다.", tone: "statusWarning" },
      APPROVER_LINE,
    ]);
  });

  it("tells a re-entry without changes apart from a new revision, and blocks on an unreadable ledger", () => {
    expect(reentryLine(prepared)).toBeNull();
    expect(reentryLine({ ...prepared, created: false, approval: view })).toEqual({ text: "내용이 바뀌지 않아 기존 승인을 그대로 보여 줍니다. 화면에 다시 들어온 것은 새 승인이 아닙니다.", tone: "foregroundMuted" });
    expect(reentryLine({ ...prepared, created: true, approval: { ...view, revision: 1, state: "stale", staleReasons: ["revision_changed"] } }))
      .toEqual({ text: "내용이 바뀌어 새 승인 후보 r2을 만들었습니다. 이전 승인은 쓰지 않습니다.", tone: "statusWarning" });
    expect(reentryLine({ ...prepared, created: false, approval: { ...view, state: "expired" } })).toBeNull();
    expect(reentryLine({ ...prepared, ledgerReadable: false })).toEqual({ text: "승인 원장을 읽지 못했습니다. 확인 전에는 승인을 기록할 수 없습니다.", tone: "statusDanger" });
  });

  it("sends the re-typed values exactly as typed with the issued nonce, and never an approved flag", () => {
    const approver = { serverId: "host-1", connectionId: "conn-1" };
    expect(approveRequestOf("illuwa-soft", prepared, { amount: "", principalHandle: "@illuwa-agent" }, approver)).toEqual({ ok: false, error: "금액과 @handle을 모두 다시 입력하세요." });
    expect(approveRequestOf("illuwa-soft", prepared, { amount: "30", principalHandle: "" }, approver)).toMatchObject({ ok: false });
    const built = approveRequestOf("illuwa-soft", prepared, { amount: " 30.0", principalHandle: "@illuwa-agent " }, approver);
    expect(built).toEqual({ ok: true, request: {
      handle: "illuwa-soft", approvalId: prepared.approvalId, revision: 2, payloadHash: prepared.payloadHash, nonce: prepared.nonce.value,
      amount: " 30.0", principalHandle: "@illuwa-agent ", approver,
    } });
    expect(JSON.stringify(built)).not.toContain("approved");
  });

  it("words the approve results, including whether the nonce was spent", () => {
    expect(approveLines({ status: "unknown-profile" })).toEqual([{ text: "프로필을 찾을 수 없습니다.", tone: "statusDanger" }]);
    expect(approveLines({ status: "approved", created: true, approval: view })).toEqual([{ text: "r2 승인을 원장에 기록했습니다. 입찰 제출은 하지 않았습니다.", tone: "statusSuccess" }]);
    expect(approveLines({ status: "approved", created: false, approval: view })).toEqual([{ text: "이미 유효한 승인이 있어 새로 기록하지 않았습니다.", tone: "foregroundMuted" }]);
    expect(approveLines({ status: "refused", nonceConsumed: false, reasons: [{ code: "amount_mismatch", detail: "d" }] }))
      .toEqual([{ text: `승인하지 않았습니다 · ${approveRefusalLabel("amount_mismatch")}: d`, tone: "statusDanger" }]);
    expect(approveLines({ status: "refused", nonceConsumed: true, reasons: [{ code: "payload_changed", detail: "d" }] })).toEqual([
      { text: `승인하지 않았습니다 · ${approveRefusalLabel("payload_changed")}: d`, tone: "statusDanger" },
      { text: "이 확인 코드는 사용되었습니다. 다시 승인하려면 \"승인 후보 준비\"를 다시 누르세요.", tone: "foregroundMuted" },
    ]);
  });

  it("makes a connection id that is not derived from any secret", () => {
    expect(newConnectionId()).toMatch(/^[0-9a-f-]{32,36}$/);
    const original = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
    try { expect(newConnectionId(() => 0.5)).toBe("8".repeat(32)); }
    finally { Object.defineProperty(globalThis, "crypto", { value: original, configurable: true }); }
  });

  it("keeps the approval screen to prepare and record; the only submit control lives in the submission section", async () => {
    const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "approval.tsx"), "utf8");
    expect(source.match(/accessibilityRole="button"/g)).toHaveLength(3);
    expect(source).not.toMatch(/submitBid|market\.bid/);
    expect(source).toContain("\"승인 기록\"");
    expect(source).toContain("<BidSubmit ");
  });

  it("shows a consumed approval as used by its attempt, never as approved again", () => {
    expect(approvalStatusLines({ ...view, state: "consumed", attemptId: "0123456789abcdef" }, new Date(T0))).toEqual([
      { text: "이 승인은 제출 시도 01234567에 사용되었습니다. 같은 승인으로 다시 보내지 않습니다. 결과는 아래 제출 상태를 보세요.", tone: "foregroundMuted" },
      APPROVER_LINE,
    ]);
  });
});
