import { APPROVAL_POLICY, type ApprovalPrepareResult, type ApprovalPreview, type ApprovalTerms, type RefusalCode } from "../shared/approval";
import { multiplyDecimal } from "../shared/decimal";
import type { ResearchStatusEntry } from "../shared/research-status";
import type { StatusColor } from "./recommendation-view";
import type { Line } from "./research-status-view";

/** Shown with every preparation: a candidate is a draft, never an approval or a bid (#76). */
export const APPROVAL_NOTE = "승인 준비는 입찰 후보 초안만 저장합니다. 승인·nonce 발급·입찰 제출은 이 화면에 없습니다.";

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
