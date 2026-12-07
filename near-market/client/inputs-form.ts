import type { z } from "zod";
import { amountErrorText, checkAmount } from "../shared/decimal";
import {
  economicsSchema, jobInputsEdit, judgmentGates, myselfEdit, type CostKind, type CostPhase, type Economics, type JobInputs, type JobInputsEdit,
  type MyselfEdit, type MyselfInputs, type SemanticJudgment,
} from "../shared/economics";

/**
 * Pure conversion between the editor's text drafts and the save payloads. Every field stays the
 * text the operator typed until save; an amount is checked with the shared decimal rules and is
 * refused, never rounded. Nothing here reads the job's budget: A is only what the operator enters.
 */

export type Check<T> = { ok: true; value: T } | { ok: false; errors: string[] };

function amount(label: string, text: string, errors: string[], options: { allowZero: boolean; optional: boolean }): string | null {
  if (options.optional && text.trim() === "") return null;
  const checked = checkAmount(text, { allowZero: options.allowZero });
  if (checked.ok) return checked.value;
  errors.push(`${label}: ${amountErrorText(checked.error)}`);
  return null;
}

function count(label: string, text: string, errors: string[]): number | null {
  if (text.trim() === "") return null;
  if (!/^(0|[1-9][0-9]*)$/.test(text.trim())) { errors.push(`${label}: 0 이상의 정수여야 합니다`); return null; }
  return Number(text.trim());
}

function issues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.join(".") || "입력"}: ${issue.message}`);
}

// ---------------------------------------------------------------------------------------------
// Job inputs
// ---------------------------------------------------------------------------------------------

export interface CostDraft { id: string; kind: CostKind; phase: CostPhase; rateId: string; label: string; low: string; base: string; high: string }
export type JudgmentGate = typeof judgmentGates[number];
export interface JobDraft {
  amount: string;
  amountSource: "proposed" | "existing_bid" | "";
  amountNote: string;
  costs: CostDraft[];
  competitionCount: string;
  competitionSource: string;
  buyerCompleted: string;
  buyerPaid: string;
  buyerDisputes: string;
  buyerSource: string;
  /** The operator's current choice per gate; empty means "no manual judgment". */
  choices: Record<JudgmentGate, string>;
}

/** The choices a manual judgment may take for each gate the engine cannot read from fields. */
export const JUDGMENT_CHOICES: Record<JudgmentGate, { value: string; label: string }[]> = {
  paid_work: [{ value: "pass", label: "유상 작업 맞음" }, { value: "hold", label: "확인 필요" }, { value: "exclude", label: "유상 작업 아님" }],
  eligibility: [{ value: "pass", label: "수행 자격 있음" }, { value: "hold", label: "확인 필요" }, { value: "exclude", label: "자격 없음" }],
  delivery_terms: [{ value: "pass", label: "납품 조건 명확" }, { value: "hold", label: "확인 필요" }, { value: "exclude", label: "수용 불가" }],
  schedule: [{ value: "pass", label: "기한 안 납품 가능" }, { value: "hold", label: "기한·선정 기간 확인 필요" }, { value: "exclude", label: "기한 경과·납품 불가" }],
  lane: [{ value: "one_off", label: "일회성" }, { value: "operated", label: "운영형" }],
  followup: [{ value: "strong", label: "후속 강함" }, { value: "weak", label: "후속 약함" }, { value: "none", label: "후속 없음" }],
};
export const GATE_TITLES: Record<JudgmentGate, string> = { paid_work: "유상 작업", eligibility: "수행 자격", delivery_terms: "납품 조건", schedule: "납품 기한·선정 기간", lane: "lane", followup: "후속" };

/** The latest stored judgment per gate, as the engine reads it. */
export function latestChoices(judgments: readonly SemanticJudgment[]): Record<JudgmentGate, string> {
  const choices = Object.fromEntries(judgmentGates.map((gate) => [gate, ""])) as Record<JudgmentGate, string>;
  for (const judgment of judgments) choices[judgment.gateId] = judgment.choice;
  return choices;
}

export function emptyCost(index: number): CostDraft {
  return { id: `cost-${index + 1}`, kind: "time", phase: "post_award", rateId: "", label: "", low: "", base: "", high: "" };
}

export function jobDraft(stored: JobInputs | undefined): JobDraft {
  const text = (value: string | number | null | undefined) => value === null || value === undefined ? "" : String(value);
  return {
    amount: text(stored?.amount), amountSource: stored?.amountSource ?? "", amountNote: stored?.amountNote ?? "",
    costs: (stored?.costs ?? []).map((line) => ({ ...line, rateId: text(line.rateId), low: text(line.low), base: text(line.base), high: text(line.high) })),
    competitionCount: text(stored?.competition?.count), competitionSource: stored?.competition?.source ?? "",
    buyerCompleted: text(stored?.buyerHistory?.completed), buyerPaid: text(stored?.buyerHistory?.paid),
    buyerDisputes: text(stored?.buyerHistory?.openDisputes), buyerSource: stored?.buyerHistory?.source ?? "",
    choices: latestChoices(stored?.judgments ?? []),
  };
}

/**
 * Builds the job save payload. Stored judgments are kept and a manual judgment is appended only for
 * a gate whose choice changed, so the decision record keeps who decided what and when.
 */
export function jobPayload(draft: JobDraft, stored: JobInputs | undefined, now: string): Check<JobInputsEdit> {
  const errors: string[] = [];
  const A = amount("제안 예정액 A", draft.amount, errors, { allowZero: false, optional: true });
  if (A !== null && draft.amountSource === "") errors.push("금액 출처: 제안 예정액 또는 기존 입찰액을 고르세요");
  const costs = draft.costs.map((line, index) => {
    const label = `비용 ${index + 1}(${line.label || line.id})`;
    return {
      id: line.id, kind: line.kind, phase: line.phase, label: line.label, rateId: line.rateId.trim() === "" ? null : line.rateId.trim(),
      low: amount(`${label} low`, line.low, errors, { allowZero: true, optional: true }),
      base: amount(`${label} base`, line.base, errors, { allowZero: true, optional: true }),
      high: amount(`${label} high`, line.high, errors, { allowZero: true, optional: true }),
    };
  });
  const competitors = count("유효 경쟁 입찰 수", draft.competitionCount, errors);
  if (competitors !== null && draft.competitionSource.trim() === "") errors.push("경쟁 근거: 출처를 적어 주세요");
  const buyer = [count("완료 건수", draft.buyerCompleted, errors), count("지급 건수", draft.buyerPaid, errors), count("미해결 분쟁", draft.buyerDisputes, errors)] as const;
  const anyBuyer = buyer.some((value) => value !== null);
  if (anyBuyer && draft.buyerSource.trim() === "") errors.push("구매 이력: 출처를 적어 주세요");
  if (errors.length > 0) return { ok: false, errors };

  const previous = latestChoices(stored?.judgments ?? []);
  const appended = judgmentGates.filter((gate) => draft.choices[gate] !== "" && draft.choices[gate] !== previous[gate])
    .map((gate): SemanticJudgment => ({ gateId: gate, choice: draft.choices[gate], source: "manual", confidence: null, reason: "운영자 입력", evidenceHash: "", at: now }));
  const keepCompetition = stored?.competition && stored.competition.count === competitors && stored.competition.source === draft.competitionSource.trim();
  const parsed = jobInputsEdit.safeParse({
    amount: A, amountSource: A === null ? null : draft.amountSource, amountNote: draft.amountNote, costs,
    competition: competitors === null ? null : keepCompetition ? stored?.competition : { count: competitors, observedAt: now, source: draft.competitionSource.trim() },
    buyerHistory: anyBuyer ? { completed: buyer[0], paid: buyer[1], openDisputes: buyer[2], source: draft.buyerSource.trim(), checkedAt: now } : null,
    judgments: [...(stored?.judgments ?? []), ...appended],
  });
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, errors: issues(parsed.error) };
}

// ---------------------------------------------------------------------------------------------
// Myself commitments
// ---------------------------------------------------------------------------------------------

/** An empty container field is an unknown usage the capacity gate holds on, not "no containers". */
export const CONTAINER_UNITS_HINT = "사용하지 않으면 0을 입력합니다. 비워 두면 미확인으로 보고 용량 판정을 보류합니다";

export interface CommitmentDraft { id: string; label: string; hours: string; containerUnits: string }
export interface MyselfDraft { commitments: CommitmentDraft[]; complete: boolean }

export function myselfDraft(stored: MyselfInputs | null | undefined): MyselfDraft {
  return {
    commitments: (stored?.commitments ?? []).map((item) => ({ id: item.id, label: item.label, hours: item.hours, containerUnits: item.containerUnits ?? "" })),
    // The confirmation is not carried over silently: an edit starts from the stored state as it is.
    complete: stored?.complete ?? false,
  };
}

export function myselfPayload(draft: MyselfDraft): Check<MyselfEdit> {
  const errors: string[] = [];
  const commitments = draft.commitments.map((item, index) => {
    const label = `약정 ${index + 1}(${item.label || item.id})`;
    return {
      id: item.id, label: item.label,
      hours: amount(`${label} 남은 시간`, item.hours, errors, { allowZero: true, optional: false }),
      containerUnits: amount(`${label} 컨테이너`, item.containerUnits, errors, { allowZero: true, optional: true }),
    };
  });
  if (errors.length > 0) return { ok: false, errors };
  const parsed = myselfEdit.safeParse({ commitments, complete: draft.complete });
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, errors: issues(parsed.error) };
}

// ---------------------------------------------------------------------------------------------
// Rate settings
// ---------------------------------------------------------------------------------------------

export interface RateDraft { id: string; kind: "token" | "container"; label: string; unit: string; price: string }
export interface EconomicsDraft { hourlyRate: string; costTableVersion: string; availableHours: string; containerLimit: string; rates: RateDraft[] }

export function economicsDraft(values: Economics): EconomicsDraft {
  return {
    hourlyRate: values.hourlyRate ?? "", costTableVersion: values.costTableVersion, availableHours: values.availableHours ?? "",
    containerLimit: values.containerLimit ?? "", rates: values.rates.map((rate) => ({ ...rate })),
  };
}

export function economicsPayload(draft: EconomicsDraft): Check<Economics> {
  const errors: string[] = [];
  const optional = { allowZero: true, optional: true };
  const values = {
    hourlyRate: amount("시간단가", draft.hourlyRate, errors, optional),
    costTableVersion: draft.costTableVersion,
    availableHours: amount("가용 시간", draft.availableHours, errors, optional),
    containerLimit: amount("컨테이너 한도", draft.containerLimit, errors, optional),
    rates: draft.rates.map((rate, index) => ({ ...rate, price: amount(`단가 ${index + 1}(${rate.label || rate.id})`, rate.price, errors, { allowZero: true, optional: false }) })),
  };
  if (draft.rates.some(({ id }) => id.trim() === "")) errors.push("단가 id가 비어 있습니다");
  if (new Set(draft.rates.map(({ id }) => id.trim())).size !== draft.rates.length) errors.push("단가 id가 중복됩니다");
  if (errors.length > 0) return { ok: false, errors };
  const parsed = economicsSchema.safeParse(values);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, errors: issues(parsed.error) };
}

/** Korean text for a save result; a conflict asks for a reload instead of overwriting. */
export function saveMessage(result: { status: "saved"; revision: number } | { status: "conflict"; revision: number } | { status: "unknown-profile" }): { text: string; ok: boolean } {
  if (result.status === "saved") return { ok: true, text: `입력 revision ${result.revision} 저장. 이전 revision은 그대로 보존됩니다.` };
  if (result.status === "conflict") return { ok: false, text: `다른 저장이 먼저 반영됐습니다(revision ${result.revision}). 목록을 새로 읽은 뒤 다시 입력하세요.` };
  return { ok: false, text: "연결되지 않은 handle입니다." };
}
