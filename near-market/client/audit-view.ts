import {
  observationKinds, RETENTION_POLICY, type AuditEvent, type AuditResult, type ObservationCounts, type ObservationKind, type RetentionSkip,
  type RetentionSummary, type ReviewFlag,
} from "../shared/audit";
import type { Line } from "./research-status-view";
import { attemptStateLabel, attemptTone } from "./submission-view";

const DAY = 24 * 60 * 60_000;
const minute = (at: string) => at.slice(0, 16).replace("T", " ");
const short = (hash: string) => hash.slice(0, 12);

/** Shown above the audit records: what the screen never shows, and that it only reads. */
export const AUDIT_NOTE = "감사 기록은 승인 원장을 읽기만 합니다. 토큰·헤더·쿠키·nonce·제안서 본문·시장 오류 원문은 표시하지 않고, "
  + "해시·상태·시각과 오류 코드·요청 ID만 보여 줍니다.";

/** The retention policy in one sentence, from the shared constants. */
export const RETENTION_NOTE = `보관 정리(${RETENTION_POLICY.version}): 승인되지 않은 조사·후보는 ${RETENTION_POLICY.unapprovedMs / DAY}일, `
  + `승인·제출 증거는 정리 시점부터 ${RETENTION_POLICY.evidenceMs / DAY}일 뒤 해시만 남긴 묘비로 바꾸고 묘비는 ${RETENTION_POLICY.tombstoneMs / DAY}일 보관합니다. `
  + `잠긴 시도(제출 중·결과 불명·미검증)는 지우지 않고 ${RETENTION_POLICY.reviewEveryMs / DAY}일마다 재검토로 표시합니다. 원장은 지우거나 고치지 않습니다.`;

const kinds: Record<ObservationKind, { label: string; tone: Line["tone"] }> = {
  error: { label: "오류", tone: "statusDanger" },
  stale: { label: "승인 만료·변경(stale)", tone: "statusWarning" },
  unknown: { label: "결과 불명", tone: "statusWarning" },
  conflict409: { label: "409 충돌", tone: "statusDanger" },
  reconcileFailed: { label: "대조 실패", tone: "statusWarning" },
  capabilityBlocked: { label: "안전장치 미비 차단", tone: "statusWarning" },
};
export function observationLabel(kind: ObservationKind): string { return kinds[kind].label; }

/** One line per counted kind; a zero count is muted. */
export function countLines(counts: ObservationCounts, recordedSince: string | null): Line[] {
  const lines = observationKinds.map((kind) => ({ text: `${kinds[kind].label}: ${counts[kind]}건`, tone: counts[kind] === 0 ? "foregroundMuted" as const : kinds[kind].tone }));
  lines.push({
    text: recordedSince ? `오류·stale·차단 건수는 ${minute(recordedSince)}부터 데몬이 기록한 값을 포함합니다.` : "오류·stale·차단 응답은 아직 기록되지 않았습니다. 결과 불명·409·대조 실패는 원장에서 셉니다.",
    tone: "foregroundMuted",
  });
  return lines;
}

/** One ledger event as a single line. */
export function eventLine(event: AuditEvent): Line {
  switch (event.kind) {
    case "approval":
      return { text: `${minute(event.at)} 승인 · 잡 ${event.jobId} r${event.revision} · payload ${short(event.payloadHash)} · 승인자 ${event.approverId} · 만료 ${minute(event.expiresAt)}`, tone: "statusSuccess" };
    case "consume":
      return { text: `${minute(event.at)} 승인 소비 · 잡 ${event.jobId} r${event.revision} · 시도 ${event.attemptId.slice(0, 8)} · 본문 ${short(event.request.bodySha256)}`, tone: "foregroundMuted" };
    case "outcome": {
      const parts = [`${minute(event.at)} 결과 ${attemptStateLabel(event.state)}`, `시도 ${event.attemptId.slice(0, 8)}`];
      if (event.jobId) parts.push(`잡 ${event.jobId}`);
      if (event.httpStatus !== null) parts.push(`HTTP ${event.httpStatus}`);
      if (event.marketError) parts.push(`오류 코드 ${event.marketError.code ?? "없음"} · 요청 ID ${event.marketError.requestId ?? "없음"}`);
      if (event.reconcile) parts.push(`재조회 ${event.reconcile.reads}회 · ${event.reconcile.found}`);
      return { text: parts.join(" · "), tone: attemptTone(event.state) };
    }
  }
}

/** Every locked attempt with its review state; nothing here releases a lock. */
export function reviewLines(reviews: ReviewFlag[]): Line[] {
  if (reviews.length === 0) return [{ text: "잠긴 시도가 없습니다.", tone: "foregroundMuted" }];
  return reviews.map((review) => ({
    text: `${review.due ? `재검토 필요(${review.periods * RETENTION_POLICY.reviewEveryMs / DAY}일 경과)` : "잠김"} · 잡 ${review.jobId} · ${attemptStateLabel(review.state)} · `
      + `마지막 기록 ${minute(review.since)} · 다음 재검토 ${minute(review.nextReviewAt)}`,
    tone: review.due ? "statusWarning" : "foregroundMuted",
  }));
}

const skips: Record<RetentionSkip, string> = {
  ledger_corrupt: "원장 손상으로 승인·조사 정리 건너뜀",
  ledger_unreadable: "원장을 읽지 못해 정리 건너뜀",
  candidate_unreadable: "읽지 못한 승인 후보를 그대로 둠",
  tombstone_unreadable: "읽지 못한 묘비를 그대로 둠",
  claim_unreadable: "읽지 못한 조사 기록을 그대로 둠",
  runs_failed: "추천 실행 기록 정리 실패",
};

/** The last cleanup, or that none has run since the plugin started. */
export function retentionLines(summary: RetentionSummary | null): Line[] {
  if (!summary) return [{ text: "플러그인 시작 뒤 아직 보관 정리가 실행되지 않았습니다(시작 1분 뒤, 이후 하루 한 번).", tone: "foregroundMuted" }];
  const lines: Line[] = [{
    text: `${minute(summary.at)} 정리 · 미승인 후보 ${summary.unapprovedRemoved} · 묘비 전환 ${summary.tombstoned} · 묘비 삭제 ${summary.tombstonesRemoved} · `
      + `조사 ${summary.researchRemoved} · 추천 실행 ${summary.runsRemoved} · 잠겨서 보존 ${summary.lockedKept}`,
    tone: "foregroundMuted",
  }];
  for (const skip of summary.skipped) lines.push({ text: skips[skip], tone: "statusWarning" });
  if (summary.error) lines.push({ text: `정리가 중간에 멈췄습니다(${summary.error}). 끝내지 못한 항목은 지우지 않았습니다.`, tone: "statusDanger" });
  return lines;
}

/** The ledger's state as a line, or null when it was read. */
export function ledgerLine(result: Extract<AuditResult, { status: "ok" }>): Line | null {
  if (result.ledger.state === "ok") return null;
  const where = result.ledger.line === null ? "" : ` ${result.ledger.line}번째 줄`;
  return { text: `승인 원장${where}을 읽지 못했습니다. 파일은 그대로 두었고 감사 기록을 표시하지 않습니다.`, tone: "statusDanger" };
}
