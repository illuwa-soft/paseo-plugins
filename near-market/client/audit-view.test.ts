import { describe, expect, it } from "vitest";
import { observationKinds, retentionSkips, type AuditEvent, type AuditResult } from "../shared/audit";
import { AUDIT_NOTE, countLines, eventLine, ledgerLine, observationLabel, RETENTION_NOTE, retentionLines, reviewLines } from "./audit-view";

const at = "2026-12-07T01:00:00.000Z";

describe("audit view (#79)", () => {
  it("states what is never shown and the retention numbers from the shared policy", () => {
    expect(AUDIT_NOTE).toContain("토큰·헤더·쿠키·nonce·제안서 본문·시장 오류 원문은 표시하지 않고");
    expect(RETENTION_NOTE).toContain("30일");
    expect(RETENTION_NOTE).toContain("90일");
    expect(RETENTION_NOTE).toContain("365일");
    expect(RETENTION_NOTE).toContain("원장은 지우거나 고치지 않습니다");
  });

  it("labels every counted kind in Korean and mutes a zero count", () => {
    expect(observationKinds.map(observationLabel)).toEqual(["오류", "승인 만료·변경(stale)", "결과 불명", "409 충돌", "대조 실패", "안전장치 미비 차단"]);
    const lines = countLines({ error: 1, stale: 0, unknown: 2, conflict409: 1, reconcileFailed: 0, capabilityBlocked: 3 }, null);
    expect(lines.map((line) => line.tone)).toEqual(["statusDanger", "foregroundMuted", "statusWarning", "statusDanger", "foregroundMuted", "statusWarning", "foregroundMuted"]);
    expect(lines[0]!.text).toBe("오류: 1건");
    expect(lines.at(-1)!.text).toContain("아직 기록되지 않았습니다");
    expect(countLines({ error: 0, stale: 0, unknown: 0, conflict409: 0, reconcileFailed: 0, capabilityBlocked: 0 }, at).at(-1)!.text).toContain("2026-12-07 01:00부터");
  });

  it("shows an outcome with only its status, error code and request id", () => {
    const event: AuditEvent = {
      kind: "outcome", eventId: "e", at, attemptId: "44444444-4444-4444-8444-444444444444", jobId: "job-1", state: "rejected", basis: "response",
      httpStatus: 400, marketError: { code: "invalid_amount", requestId: "req-9" }, bidId: null, comparisons: [], reconcile: { reads: 3, found: "none" },
    };
    expect(eventLine(event)).toEqual({ text: "2026-12-07 01:00 결과 거절됨 · 시도 44444444 · 잡 job-1 · HTTP 400 · 오류 코드 invalid_amount · 요청 ID req-9 · 재조회 3회 · none", tone: "statusDanger" });
    expect(eventLine({
      kind: "approval", eventId: "e", at, approvalId: "f".repeat(32), jobId: "job-1", revision: 2, payloadHash: "a".repeat(64), evidenceHash: "b".repeat(64),
      approverId: "host-1/conn-1", approverVerification: "client-supplied", expiresAt: at, expiresBy: "ttl", policyVersion: "approved-bid-v1",
      principal: { agentId: "agent", credentialBindingId: "binding" },
    })).toEqual({ text: `2026-12-07 01:00 승인 · 잡 job-1 r2 · payload ${"a".repeat(12)} · 승인자 host-1/conn-1 · 만료 2026-12-07 01:00`, tone: "statusSuccess" });
  });

  it("flags a locked attempt due for review in the warning tone, and says when none is locked", () => {
    expect(reviewLines([])).toEqual([{ text: "잠긴 시도가 없습니다.", tone: "foregroundMuted" }]);
    const base = { attemptId: "a", approvalId: "b", jobId: "job-1", state: "unknown_submission" as const, since: at, nextReviewAt: "2027-03-07T01:00:00.000Z" };
    expect(reviewLines([{ ...base, periods: 0, due: false }])[0]).toEqual({ text: "잠김 · 잡 job-1 · 결과 불명 · 마지막 기록 2026-12-07 01:00 · 다음 재검토 2027-03-07 01:00", tone: "foregroundMuted" });
    expect(reviewLines([{ ...base, periods: 2, due: true }])[0]!).toMatchObject({ text: expect.stringContaining("재검토 필요(180일 경과)"), tone: "statusWarning" });
  });

  it("summarizes the last cleanup with every skip and an early stop", () => {
    expect(retentionLines(null)[0]!.text).toContain("아직 보관 정리가 실행되지 않았습니다");
    const lines = retentionLines({
      policyVersion: "retention-v1", at, unapprovedRemoved: 1, tombstoned: 2, tombstonesRemoved: 3, researchRemoved: 4, runsRemoved: 5, lockedKept: 6,
      skipped: [...retentionSkips], error: "retention_failed",
    });
    expect(lines[0]!.text).toBe("2026-12-07 01:00 정리 · 미승인 후보 1 · 묘비 전환 2 · 묘비 삭제 3 · 조사 4 · 추천 실행 5 · 잠겨서 보존 6");
    expect(lines.slice(1, -1).every((line) => line.tone === "statusWarning" && line.text.length > 0)).toBe(true);
    expect(lines).toHaveLength(retentionSkips.length + 2);
    expect(lines.at(-1)!.tone).toBe("statusDanger");
  });

  it("reports a damaged ledger by line", () => {
    const ok: Extract<AuditResult, { status: "ok" }> = { status: "ok", ledger: { state: "ok" }, events: [], total: 0, counts: { error: 0, stale: 0, unknown: 0, conflict409: 0, reconcileFailed: 0, capabilityBlocked: 0 }, recordedSince: null, reviews: [], retention: null };
    expect(ledgerLine(ok)).toBeNull();
    expect(ledgerLine({ ...ok, ledger: { state: "corrupt", line: 4 } })).toEqual({ text: "승인 원장 4번째 줄을 읽지 못했습니다. 파일은 그대로 두었고 감사 기록을 표시하지 않습니다.", tone: "statusDanger" });
  });
});
