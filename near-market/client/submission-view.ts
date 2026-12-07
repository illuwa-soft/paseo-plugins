import type { ApprovalView } from "../shared/approval";
import {
  SUBMISSION_POLICY, type AttemptReadResult, type AttemptState, type AttemptView, type ComparedField, type OutcomeBasis, type SubmitRefusalCode,
  type SubmitResult,
} from "../shared/submission";
import type { Line } from "./research-status-view";

/** Shown above the submit control. */
export const SUBMIT_NOTE = "입찰 제출은 기본으로 꺼져 있습니다. 서버 설정에서 파일럿으로 지정한 잡 하나만, 에이전트 명의가 확인된 상태에서 "
  + "승인 한 건당 한 번만 보냅니다. 결과가 불분명하면 다시 보내지 않고 내 입찰 목록만 다시 읽습니다. 철회·수정·재입찰은 이 화면에 없습니다.";

const stateLabels: Record<AttemptState, string> = {
  submitting: "제출 중",
  confirmed_submitted: "제출 확인",
  sent_unverified: "전송됨 · 미검증",
  existing_match: "기존 입찰과 일치",
  conflict: "충돌",
  rejected: "거절됨",
  unknown_submission: "결과 불명",
};
export function attemptStateLabel(state: AttemptState): string { return stateLabels[state]; }

const stateTones: Record<AttemptState, Line["tone"]> = {
  submitting: "foregroundMuted",
  confirmed_submitted: "statusSuccess",
  sent_unverified: "statusWarning",
  existing_match: "statusSuccess",
  conflict: "statusDanger",
  rejected: "statusDanger",
  unknown_submission: "statusWarning",
};
export function attemptTone(state: AttemptState): Line["tone"] { return stateTones[state]; }

/** What each state means for the operator, and what to do next; `existing_match` depends on its basis. */
const stateMeanings: Record<Exclude<AttemptState, "existing_match">, string> = {
  submitting: "보내기 직전에 원장에 기록했습니다. 시장 응답을 기다리거나, 재시작 뒤라면 내 입찰 목록만 다시 읽습니다. 다시 보내지 않습니다.",
  confirmed_submitted: "응답과 내 입찰 목록 모두에서 승인한 금액·제안서와 같은 입찰을 확인했습니다.",
  sent_unverified: "시장이 201로 받았지만 응답이나 내 입찰 목록에서 승인 내용과 같다고 확인하지 못했습니다. 이 잡의 새 제출을 막습니다. 시장 화면에서 직접 확인하세요.",
  conflict: "같은 잡에 승인 내용과 다른 내 입찰이 있습니다. 시장 화면에서 직접 확인하세요.",
  rejected: "시장이 오류 코드와 함께 거절했습니다. 입찰은 만들어지지 않았습니다.",
  unknown_submission: "시장에 닿았는지 알 수 없습니다. 다시 보내지 않으며, 확정될 때까지 이 잡의 새 제출을 막습니다. 시장 화면에서 직접 확인하세요.",
};

/**
 * An existing match always follows the one POST of this attempt (or, after a restart, possibly
 * one): it says the agent's own bid now matches the approval, not that nothing was sent.
 */
const existingMatchMeanings: Record<OutcomeBasis, string> = {
  response: "내 입찰 목록에 승인 내용과 같은 입찰이 있습니다. 이 시도의 POST는 한 번 보냈고 다시 보내지 않습니다.",
  conflict_readback: "이 시도의 POST에 시장이 409(이미 입찰 있음)로 답했고, 내 입찰 목록에 승인 내용과 같은 입찰이 있습니다. 다시 보내지 않습니다.",
  reconcile: "응답이 불분명했던 이 시도의 POST 뒤 내 입찰 목록에서 승인 내용과 같은 입찰을 찾았습니다. 다시 보내지 않습니다.",
  restart: "재시작 전에 보냈을 수 있는 이 시도의 POST 뒤 내 입찰 목록에서 승인 내용과 같은 입찰을 찾았습니다. 다시 보내지 않습니다.",
};

/** The meaning line of an attempt. */
export function attemptMeaning(view: Pick<AttemptView, "state" | "basis">): string {
  if (view.state === "existing_match") return existingMatchMeanings[view.basis ?? "response"];
  return stateMeanings[view.state];
}

const basisLabels: Record<OutcomeBasis, string> = {
  response: "POST 응답",
  conflict_readback: "409 뒤 내 입찰 목록",
  reconcile: "내 입찰 목록 재확인",
  restart: "재시작 뒤 내 입찰 목록",
};

const fieldLabels: Record<ComparedField, string> = {
  bidId: "bidId", jobId: "잡", bidderAgentId: "입찰 명의", amount: "금액", proposal: "제안서", slaSeconds: "SLA", verifiableOffered: "검증 가능 결과", validUntil: "quote 유효 기한",
};

const findingLabels = { match: "일치하는 입찰 있음", differ: "다른 입찰 있음", none: "입찰 없음", unreadable: "목록을 읽지 못함" } as const;

const utcSecond = (at: string) => `${new Date(at).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** The attempt status lines: state, meaning, request, answer, comparisons and re-reads. */
export function attemptLines(view: AttemptView): Line[] {
  const lines: Line[] = [
    { text: `제출 상태: ${attemptStateLabel(view.state)}${view.active ? " · 확인 진행 중" : ""}`, tone: attemptTone(view.state) },
    { text: attemptMeaning(view), tone: "foregroundMuted" },
    { text: `시도 ${view.attemptId.slice(0, 8)} · r${view.revision} · 시작 ${utcSecond(view.startedAt)} · 갱신 ${utcSecond(view.updatedAt)}`, tone: "foregroundMuted" },
    { text: `요청 ${view.request.method} ${view.request.url} · ${view.request.contentType} · 본문 SHA-256 ${view.request.bodySha256.slice(0, 12)}…`, tone: "foregroundMuted" },
  ];
  const answer = [
    view.basis ? `근거 ${basisLabels[view.basis]}` : null,
    view.httpStatus === null ? (view.basis ? "HTTP 응답 없음" : null) : `HTTP ${view.httpStatus}`,
    view.marketError?.code ? `오류 코드 ${view.marketError.code}` : null,
    view.marketError?.requestId ? `requestId ${view.marketError.requestId}` : null,
    view.bidId ? `bidId ${view.bidId}` : null,
  ].filter((part): part is string => part !== null);
  if (answer.length > 0) lines.push({ text: answer.join(" · "), tone: "foregroundMuted" });
  for (const comparison of view.comparisons) {
    const differ = comparison.fields.filter(({ result }) => result === "mismatch").map(({ field }) => fieldLabels[field]);
    const missing = comparison.fields.filter(({ result }) => result === "missing").map(({ field }) => fieldLabels[field]);
    const source = comparison.source === "response" ? "응답" : "내 입찰 목록";
    const text = differ.length === 0 && missing.length === 0 ? `${source}: 승인 내용과 모두 일치`
      : `${source}: ${[differ.length > 0 ? `다름 ${differ.join(", ")}` : null, missing.length > 0 ? `없음 ${missing.join(", ")}` : null].filter(Boolean).join(" · ")}`;
    lines.push({ text, tone: differ.length > 0 ? "statusDanger" : missing.length > 0 ? "statusWarning" : "foregroundMuted" });
  }
  if (view.reconcile) {
    const total = SUBMISSION_POLICY.reconcileDelaysMs.length;
    lines.push({ text: `내 입찰 목록 재확인 ${view.reconcile.reads}/${total}회 · ${findingLabels[view.reconcile.found]}`, tone: "foregroundMuted" });
  }
  if (view.locked) lines.push({ text: "이 잡은 새 제출이 막혀 있습니다. 시장 화면에서 결과를 확인하세요.", tone: "statusWarning" });
  return lines;
}

const refusalLabels: Record<SubmitRefusalCode, string> = {
  pilot_job_mismatch: "파일럿으로 지정한 잡이 아님",
  identity_needs_check: "에이전트 명의 확인 필요",
  approval_not_found: "승인 기록 없음",
  approval_mismatch: "승인 기록과 요청이 다름",
  approval_stale: "승인 무효(stale)",
  approval_expired: "승인 만료",
  submit_busy: "같은 잡의 제출·확인 진행 중",
  job_locked: "이전 제출 결과 미확인",
  candidate_store_corrupt: "저장된 승인 후보 파일 손상",
  credential_changed: "키·명의 변경",
  payload_changed: "승인 내용 변경",
  job_unavailable: "잡 조회 실패",
  candidate_refused: "승인 후보 조건 불충족",
  job_not_open: "공고가 열려 있지 않음",
  verifiable_required: "검증 가능 결과 필요",
  deadline_unknown: "마감 시각 확인 불가",
  deadline_passed: "마감 경과",
  capacity_unconfirmed: "용량 확인 안 됨",
  capacity_changed: "조사 뒤 작업량 증가",
  net_payout_unconfirmed: "순수령액 확인 안 됨",
  bids_unavailable: "내 입찰 목록 조회 실패",
  duplicate_bid: "이미 이 잡에 내 입찰 있음",
  request_mismatch: "요청이 승인 내용과 다름",
  ledger_corrupt: "승인 원장 손상",
  ledger_write_failed: "승인 원장 기록 실패",
  clock_unknown: "시각 확인 불가",
  lock_failed: "제출 잠금 생성 실패",
  precheck_failed: "보내기 전 확인 중 오류",
  settings_changed: "조사 뒤 단가·원가표·용량 설정 변경",
  myself_changed: "조사 뒤 Myself 약정 변경",
  inputs_changed: "조사 뒤 운영 입력 변경",
  capacity_exceeded: "지금 용량 초과",
};
export function submitRefusalLabel(code: SubmitRefusalCode): string { return refusalLabels[code]; }

const disabledReasons = {
  default_off: "제출 기능이 꺼져 있습니다(기본값). 아무것도 보내지 않았습니다.",
  settings_unreadable: "제출 설정을 읽지 못해 꺼진 것으로 봅니다. 아무것도 보내지 않았습니다.",
  pilot_without_job: "파일럿 잡이 지정되지 않아 꺼진 것으로 봅니다. 아무것도 보내지 않았습니다.",
} as const;

/** The lines for a submit result. A refusal or a disabled switch always says that nothing was sent. */
export function submitLines(result: SubmitResult): Line[] {
  switch (result.status) {
    case "unknown-profile": return [{ text: "프로필을 찾을 수 없습니다. 아무것도 보내지 않았습니다.", tone: "statusDanger" }];
    case "writes_disabled": return [{ text: disabledReasons[result.reason], tone: "foregroundMuted" }];
    case "refused": return result.reasons.map((reason, index) => ({
      text: `${index === 0 ? "보내지 않았습니다 · " : ""}${submitRefusalLabel(reason.code)}: ${reason.detail}`, tone: "statusDanger" as const,
    }));
    case "attempt": return [
      ...(result.created ? [] : [{ text: "이 승인은 이미 제출 시도에 쓰였습니다. 같은 시도를 보여 주며 다시 보내지 않았습니다.", tone: "foregroundMuted" as const }]),
      ...attemptLines(result.attempt),
    ];
  }
}

/** The lines for a read of the latest attempt. */
export function attemptReadLines(result: AttemptReadResult): Line[] {
  switch (result.status) {
    case "unknown-profile": return [{ text: "프로필을 찾을 수 없습니다.", tone: "statusDanger" }];
    case "none": return [{ text: "제출 시도 없음", tone: "foregroundMuted" }];
    case "ledger_corrupt": return [{ text: "승인 원장을 읽지 못해 제출 상태를 확인할 수 없습니다.", tone: "statusDanger" }];
    case "attempt": return attemptLines(result.attempt);
  }
}

/**
 * Whether the submit button is enabled: an approval the server called approved, not yet past its
 * expiry on this clock, and no attempt for this approval yet. The server checks everything again.
 */
export function canSubmit(view: ApprovalView | null, attempt: AttemptView | null, now: Date): boolean {
  if (!view || view.state !== "approved" || attempt?.approvalEventId === view.eventId) return false;
  return Date.parse(view.expiresAt) - now.getTime() > 0;
}

/** The submit request: the approval event to consume and the revision and hash it was given for. */
export function submitRequestOf(handle: string, view: ApprovalView) {
  return { handle, approvalId: view.approvalId, eventId: view.eventId, revision: view.revision, payloadHash: view.payloadHash };
}
