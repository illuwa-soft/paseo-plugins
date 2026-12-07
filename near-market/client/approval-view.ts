import {
  APPROVAL_POLICY, APPROVAL_RECORD_POLICY, type ApprovalApproveResult, type ApprovalPrepareResult, type ApprovalPreview, type ApprovalTerms,
  type ApprovalView, type ApproveRefusalCode, type ExpiryBasis, type RefusalCode, type StaleReason,
} from "../shared/approval";
import { multiplyDecimal } from "../shared/decimal";
import type { ResearchStatusEntry } from "../shared/research-status";
import type { StatusColor } from "./recommendation-view";
import type { Line } from "./research-status-view";

/** Shown with every preparation: a candidate is a draft, and only the explicit approve click records an approval (#76, #77). */
export const APPROVAL_NOTE = "승인 준비는 입찰 후보 초안만 저장합니다. 승인은 금액과 @handle을 다시 입력하고 \"승인 기록\"을 눌렀을 때만 기록됩니다. 입찰 제출은 승인 뒤 아래 \"입찰 제출\" 칸에서 따로 하며, 기본으로 꺼져 있습니다.";

const refusals: Record<RefusalCode, string> = {
  not_usdc: "USDC 공고가 아님",
  identity_needs_check: "에이전트 명의 확인 필요",
  principal_not_self: "확인된 에이전트가 아닌 명의(asSelf·handle·다른 agentId)",
  sla_out_of_range: "SLA 범위 밖",
  amount_invalid: "금액 형식 오류(반올림하지 않음)",
  quote_fields_on_non_quote: "quote가 아닌 잡에 quote 전용 필드",
  research_not_found: "등록된 조사 결과 없음",
  research_not_ready: "ready_draft 초안이 아님",
  job_unavailable: "잡 최신 정보 조회 실패",
  job_mismatch: "조회한 잡이 조사 대상과 다름",
  amount_not_inputs: "제안 금액이 운영 입력 A와 다름",
  quote_valid_until_missing: "quote 유효 기한 없음",
  quote_valid_until_invalid: "quote 유효 기한 오류",
  research_mismatch: "조사 결과 해시 불일치",
  candidate_store_corrupt: "저장된 승인 후보 파일 손상",
};
export function refusalLabel(code: RefusalCode): string { return refusals[code]; }

/** Approval preparation is offered only for a research result that is a ready draft. */
export function canPrepare(entry: Pick<ResearchStatusEntry, "state" | "result">): boolean {
  return entry.state === "result" && entry.result?.status === "ready_draft";
}

/** Seconds as days, hours and minutes, with the exact seconds the bid carries. */
export function slaText(seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds < 0) return `${seconds}초`;
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const parts = [days ? `${days}일` : "", hours ? `${hours}시간` : "", minutes ? `${minutes}분` : ""].filter(Boolean);
  return `${parts.length ? parts.join(" ") : "0분"} (${seconds}초)`;
}

/** The range hint shown next to the SLA input. */
export const SLA_HINT = `일반 ${slaText(APPROVAL_POLICY.standardSla.min)}~${slaText(APPROVAL_POLICY.standardSla.max)}, quote ${slaText(APPROVAL_POLICY.quoteSla.min)}~${slaText(APPROVAL_POLICY.quoteSla.max)}`;

export interface ApprovalForm { amount: string; slaSeconds: string; verifiableOffered: boolean; validUntil: string }
export const DEFAULT_FORM: ApprovalForm = { amount: "", slaSeconds: String(APPROVAL_POLICY.standardSla.min), verifiableOffered: false, validUntil: "" };

/**
 * The terms the form sends. A blank amount means A from the operator inputs and a blank validUntil
 * means none; values are sent as typed and the server decides, so nothing is rounded here.
 */
export function termsOf(form: ApprovalForm): { ok: true; terms: ApprovalTerms } | { ok: false; error: string } {
  const sla = form.slaSeconds.trim();
  if (!/^\d+$/.test(sla)) return { ok: false, error: "SLA는 초 단위 정수로 입력하세요." };
  const amount = form.amount.trim();
  const validUntil = form.validUntil.trim();
  return {
    ok: true,
    terms: {
      slaSeconds: Number(sla), verifiableOffered: form.verifiableOffered,
      ...(amount === "" ? {} : { amount }),
      ...(validUntil === "" ? {} : { validUntil }),
    },
  };
}

/** The result line of a preparation request. */
export function prepareMessage(result: ApprovalPrepareResult): { text: string; color: StatusColor | "foregroundMuted" } {
  switch (result.status) {
    case "unknown-profile": return { text: "프로필을 찾을 수 없습니다.", color: "statusDanger" };
    case "refused": return { text: `승인 후보를 만들지 않았습니다: ${result.reasons.map((reason) => refusalLabel(reason.code)).join(", ")}`, color: "statusDanger" };
    case "prepared": return result.created
      ? { text: `승인 후보 r${result.revision}을 저장했습니다(승인 아님).`, color: "statusSuccess" }
      : { text: `내용이 같아 기존 승인 후보 r${result.revision}을 그대로 둡니다.`, color: "foregroundMuted" };
  }
}

/** Every reason with its detail, one line each. */
export function refusalLines(result: ApprovalPrepareResult): Line[] {
  return result.status === "refused" ? result.reasons.map((reason) => ({ text: `${refusalLabel(reason.code)}: ${reason.detail}`, tone: "statusDanger" })) : [];
}

// Exact decimal strings, never rounded for display: the preview shows what the bid would carry.
const usdc = (value: string | null) => value === null ? "미확인" : `${value} USDC`;
const short = (hash: string) => hash.slice(0, 12);
const FEE_PERCENT = `${multiplyDecimal(APPROVAL_POLICY.feeRate, "100")}%`;
const deadline = (at: string | null) => at ?? "없음";

/** The read-only preview of a prepared candidate; the proposal itself is shown whole and separately. */
export function previewLines(result: Extract<ApprovalPrepareResult, { status: "prepared" }>): Line[] {
  const preview: ApprovalPreview = result.preview;
  const lines: Line[] = [
    { text: `${preview.title ?? "(제목 없음)"} · ${preview.jobKind ?? "종류 미확인"}${preview.quote ? " (quote)" : ""} · ${preview.jobStatus ?? "상태 미확인"}`, tone: "foregroundMuted" },
    { text: `공고 예산 ${preview.budgetAmount ?? "미확인"} ${preview.budgetToken ?? ""}`.trimEnd(), tone: "foregroundMuted" },
    { text: `응모 마감 ${deadline(preview.entriesCloseAt)}`, tone: "foregroundMuted" },
    { text: `quote 마감 ${deadline(preview.quoteDeadlineAt)}`, tone: "foregroundMuted" },
    { text: `입찰 명의 ${preview.principal.handle} (agentId ${preview.principal.agentId}) · 키 바인딩 ${short(preview.principal.credentialBindingId)}`, tone: "foregroundMuted" },
    { text: `제안 금액 ${usdc(preview.amount)} · 수수료 ${FEE_PERCENT} ${usdc(preview.fee)} · 실수령 하한 ${usdc(preview.payout)}`, tone: "foregroundMuted" },
    { text: `비용 ${usdc(preview.costLow)} / ${usdc(preview.costBase)} / ${usdc(preview.costHigh)} · 순수익 ${usdc(preview.netLow)} / ${usdc(preview.netBase)} / ${usdc(preview.netHigh)} (낮음/기준/높음, 단가표 ${preview.costTableVersion})`, tone: "foregroundMuted" },
    { text: `SLA ${slaText(preview.slaSeconds)} · 검증 가능 결과 ${preview.verifiableOffered ? "제공" : "미제공"}${preview.validUntil.state === "value" ? ` · quote 유효 기한 ${String(preview.validUntil.value)}` : ""}`, tone: "foregroundMuted" },
    { text: `조사 결과 ${short(preview.research.resultHash)} · 근거 ${preview.research.evidenceCount}건${preview.research.commit ? ` · commit ${preview.research.commit.slice(0, 12)}` : ""}`, tone: "foregroundMuted" },
    { text: preview.myselfConfirmedAt ? `Myself 입찰 확인 ${preview.myselfConfirmedAt.slice(0, 16).replace("T", " ")}` : "Myself 입찰 확인 시각 없음", tone: preview.myselfConfirmedAt ? "foregroundMuted" : "statusWarning" },
    { text: `payloadHash ${result.payloadHash} · ${result.request.method} ${result.request.path}`, tone: "foregroundMuted" },
  ];
  if (preview.requiresVerifiable && !preview.verifiableOffered) lines.push({ text: "공고가 검증 가능 결과를 요구하지만 미제공으로 설정했습니다.", tone: "statusWarning" });
  if (preview.research.unknowns.length > 0) lines.push({ text: `미확인 ${preview.research.unknowns.length}건: ${preview.research.unknowns.join(" · ")}`, tone: "statusWarning" });
  return lines;
}

// ---- Approval record (#77) ----

const approveRefusals: Record<ApproveRefusalCode, string> = {
  nonce_unknown: "확인 코드를 알 수 없음",
  nonce_used: "이미 쓴 확인 코드",
  nonce_superseded: "새 확인 코드가 발급되어 무효",
  nonce_expired: "확인 코드 만료",
  nonce_mismatch: "다른 승인 후보의 확인 코드",
  amount_mismatch: "다시 입력한 금액 불일치",
  handle_mismatch: "다시 입력한 @handle 불일치",
  approver_invalid: "승인자 식별값 형식 오류",
  revision_stale: "최신 revision이 아님",
  payload_changed: "승인 내용이 바뀜",
  candidate_store_corrupt: "저장된 승인 후보 파일 손상",
  identity_needs_check: "에이전트 명의 확인 필요",
  credential_changed: "키 바인딩·명의 바뀜",
  job_unavailable: "잡 최신 정보 조회 실패",
  candidate_refused: "승인 후보 조건 불충족",
  deadline_unknown: "기한을 확인할 수 없음",
  deadline_passed: "기한이 이미 지남",
  clock_unknown: "현재 시각을 확인할 수 없음",
  ledger_corrupt: "승인 원장 손상",
  ledger_write_failed: "승인 원장 기록 실패",
  settings_changed: "조사 뒤 단가·원가표·용량 설정 변경",
  myself_changed: "조사 뒤 Myself 약정 변경",
  inputs_changed: "조사 뒤 운영 입력 변경",
};
export function approveRefusalLabel(code: ApproveRefusalCode): string { return approveRefusals[code]; }

const staleLabels: Record<StaleReason, string> = {
  revision_changed: "승인 뒤 내용이 바뀌어 새 revision이 생김",
  candidate_store_corrupt: "저장된 승인 후보 검증 실패",
  identity_not_verified: "에이전트 명의가 verified가 아님",
  credential_changed: "키 교체 또는 데몬 재시작 뒤 명의 재확인",
  policy_changed: "정책 버전 변경",
  clock_unknown: "현재 시각 확인 불가",
};
export function staleLabel(reason: StaleReason): string { return staleLabels[reason]; }

const bases: Record<ExpiryBasis, string> = {
  ttl: `승인 후 ${APPROVAL_RECORD_POLICY.ttlMs / 60_000}분`, entries_close: "응모 마감", quote_deadline: "quote 마감", quote_valid_until: "quote 유효 기한",
};
export function expiryBasisLabel(basis: ExpiryBasis): string { return bases[basis]; }

const utcMinute = (at: string) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * The approval state lines. The server's state is shown as is, except that an approval the client
 * clock already sees past its expiry is shown as expired: the display never extends an approval.
 * A job that states no entries close (null) says so next to the expiry.
 */
export function approvalStatusLines(view: ApprovalView | null, now: Date, entriesCloseAt?: string | null): Line[] {
  if (!view) return [{ text: "승인 기록 없음 · 아래에서 금액과 @handle을 다시 입력해 승인하세요.", tone: "foregroundMuted" }];
  const head = `r${view.revision} 승인 ${utcMinute(view.approvedAt)} · 승인자 ${view.approverId}(클라이언트가 보낸 값, 검증된 개인 식별 아님)`;
  if (view.state === "consumed") {
    return [
      { text: `이 승인은 제출 시도 ${view.attemptId?.slice(0, 8) ?? "?"}에 사용되었습니다. 같은 승인으로 다시 보내지 않습니다. 결과는 아래 제출 상태를 보세요.`, tone: "foregroundMuted" },
      { text: head, tone: "foregroundMuted" },
    ];
  }
  if (view.state === "stale") {
    return [
      { text: `이전 승인 무효(stale): ${view.staleReasons.map(staleLabel).join(", ")}. 다시 쓰지 않으며 새 revision을 다시 승인해야 합니다.`, tone: "statusWarning" },
      { text: head, tone: "foregroundMuted" },
    ];
  }
  const left = Date.parse(view.expiresAt) - now.getTime();
  const close = entriesCloseAt === null ? " · 응모 마감 없음(공고에 없음)" : "";
  if (view.state === "expired" || !(left > 0)) {
    return [
      { text: `승인 만료 ${utcMinute(view.expiresAt)} (${expiryBasisLabel(view.expiresBy)}). 다시 승인해야 합니다.${close}`, tone: "statusWarning" },
      { text: head, tone: "foregroundMuted" },
    ];
  }
  return [
    { text: `승인됨 · 만료 ${utcMinute(view.expiresAt)} (${expiryBasisLabel(view.expiresBy)}, 약 ${Math.ceil(left / 60_000)}분 남음)${close} · 아직 제출하지 않았습니다`, tone: "statusSuccess" },
    { text: head, tone: "foregroundMuted" },
  ];
}

/** What re-entering the screen means: an unchanged revision keeps its approval, a changed one never inherits it. */
export function reentryLine(result: Extract<ApprovalPrepareResult, { status: "prepared" }>): Line | null {
  if (!result.ledgerReadable) return { text: "승인 원장을 읽지 못했습니다. 확인 전에는 승인을 기록할 수 없습니다.", tone: "statusDanger" };
  const approval = result.approval;
  if (!approval) return null;
  if (approval.state === "stale" && result.created) return { text: `내용이 바뀌어 새 승인 후보 r${result.revision}을 만들었습니다. 이전 승인은 쓰지 않습니다.`, tone: "statusWarning" };
  if (approval.state === "approved" && !result.created) return { text: "내용이 바뀌지 않아 기존 승인을 그대로 보여 줍니다. 화면에 다시 들어온 것은 새 승인이 아닙니다.", tone: "foregroundMuted" };
  return null;
}

export interface ApproveForm { amount: string; principalHandle: string }
export const EMPTY_APPROVE_FORM: ApproveForm = { amount: "", principalHandle: "" };

export type ApproveRequest = {
  handle: string; approvalId: string; revision: number; payloadHash: string; nonce: string; amount: string; principalHandle: string;
  approver: { serverId: string; connectionId: string };
};

/**
 * The approve request for a prepared revision. The re-typed values are sent exactly as typed, with
 * no trim and no normalization: the server compares them with the stored revision.
 */
export function approveRequestOf(handle: string, result: Extract<ApprovalPrepareResult, { status: "prepared" }>, form: ApproveForm,
  approver: { serverId: string; connectionId: string }): { ok: true; request: ApproveRequest } | { ok: false; error: string } {
  if (form.amount === "" || form.principalHandle === "") return { ok: false, error: "금액과 @handle을 모두 다시 입력하세요." };
  return {
    ok: true,
    request: {
      handle, approvalId: result.approvalId, revision: result.revision, payloadHash: result.payloadHash, nonce: result.nonce.value,
      amount: form.amount, principalHandle: form.principalHandle, approver,
    },
  };
}

/** The result lines of an approve request. */
export function approveLines(result: ApprovalApproveResult): Line[] {
  switch (result.status) {
    case "unknown-profile": return [{ text: "프로필을 찾을 수 없습니다.", tone: "statusDanger" }];
    case "approved": return [result.created
      ? { text: `r${result.approval.revision} 승인을 원장에 기록했습니다. 입찰 제출은 하지 않았습니다.`, tone: "statusSuccess" }
      : { text: "이미 유효한 승인이 있어 새로 기록하지 않았습니다.", tone: "foregroundMuted" }];
    case "refused": return [
      ...result.reasons.map((reason): Line => ({ text: `승인하지 않았습니다 · ${approveRefusalLabel(reason.code)}: ${reason.detail}`, tone: "statusDanger" })),
      ...(result.nonceConsumed ? [{ text: "이 확인 코드는 사용되었습니다. 다시 승인하려면 \"승인 후보 준비\"를 다시 누르세요.", tone: "foregroundMuted" as const }] : []),
    ];
  }
}

/** A connection id for this app session. It is not a secret and identifies no person; the server records it as client-supplied. */
export function newConnectionId(random: () => number = Math.random): string {
  const uuid = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
  if (uuid) return uuid;
  return Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join("");
}
