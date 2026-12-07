import { signOf } from "../../shared/decimal";
import type { EconomicsSnapshot, OperatorInputsDocument, SemanticJudgment } from "../../shared/economics";
import { RECOMMENDATION_POLICY } from "../../shared/recommendation";
import { canonical } from "../recommend/canonical";
import { economicsGate, scheduleCapacity, type Workload } from "../recommend/engine";
import { InputStore } from "../recommend/inputs";
import { economicsSnapshotOf, engineInputs, type RecommendationDeps } from "../recommend/service";
import type { StoredBundle } from "../research/bundle";

/** What the operator has entered and set right now: the latest inputs revision and the rate settings. */
export interface CurrentInputs {
  /** The latest operator inputs revision; null when there is none or it cannot be read. */
  inputs: OperatorInputsDocument | null;
  /** The rate, cost table and capacity settings as a snapshot with its hash; null when not ready. */
  settings: EconomicsSnapshot | null;
}

/** Reads the current inputs and settings from plugin-data and the host settings document. Never throws. */
export async function currentInputsOf(root: string, economics: RecommendationDeps["economics"]): Promise<CurrentInputs> {
  const inputs = await new InputStore(root).latest().catch(() => null);
  const settings = await economicsSnapshotOf(economics).catch(() => null);
  return { inputs, settings };
}

/** Why the research a revision was built on no longer matches what the operator has entered or set. */
export type InputsStaleCode = "settings_changed" | "myself_changed" | "inputs_changed";
/** Why the current inputs do not allow the bid now. */
export type CurrentTermsCode = "capacity_exceeded" | "capacity_unconfirmed" | "net_payout_unconfirmed";

const short = (hash: string) => hash.slice(0, 12);

/**
 * Compares the current inputs with the snapshot the research bundle recorded (#69 story 42, #77):
 * the rate settings hash (hourly rate, cost table, available hours, container limit), the Myself
 * commitments with their confirmation, and the inputs revision. Any difference needs a new research
 * and candidate revision. A Myself change is named apart from the revision it comes with.
 */
export function inputsStaleReasons(bundle: StoredBundle, current: CurrentInputs): { code: InputsStaleCode; detail: string }[] {
  const reasons: { code: InputsStaleCode; detail: string }[] = [];
  const was = bundle.economics.settings.sha256;
  if (current.settings === null) {
    reasons.push({ code: "settings_changed", detail: "현재 단가·원가표·용량 설정을 읽지 못해 조사 당시 설정과 같은지 확인하지 못했습니다. 설정을 확인하세요" });
  } else if (current.settings.sha256 !== was) {
    reasons.push({ code: "settings_changed", detail: `조사 뒤 단가·원가표·용량 설정이 바뀌었습니다(${short(was)} → ${short(current.settings.sha256)}). 다시 조사해 새 revision을 승인하세요` });
  }
  const revision = bundle.economics.inputsRevision;
  if (current.inputs === null) {
    reasons.push({ code: "inputs_changed", detail: `현재 운영 입력을 읽지 못해 조사 당시 입력 r${revision ?? "없음"}과 같은지 확인하지 못했습니다` });
    return reasons;
  }
  const myself = current.inputs.myself;
  const now = myself ? { commitments: myself.commitments, complete: myself.complete, confirmedAt: myself.confirmedAt } : null;
  if (canonical(now) !== canonical(bundle.capacity.myself)) {
    reasons.push({ code: "myself_changed", detail: `조사 뒤 Myself 진행 중 약정이나 그 확인이 바뀌었습니다(약정 ${bundle.capacity.myself?.commitments.length ?? 0}건 → ${now?.commitments.length ?? 0}건). 다시 조사해 새 revision을 승인하세요` });
  } else if (current.inputs.revision !== revision) {
    reasons.push({ code: "inputs_changed", detail: `조사 뒤 운영 입력이 바뀌었습니다(r${revision ?? "없음"} → r${current.inputs.revision}). 다시 조사해 새 revision을 승인하세요` });
  }
  return reasons;
}

/**
 * The schedule and capacity gate and the net low, computed again from the current inputs, settings
 * and workload with the engine's own functions (#69 story 43, #78 step 4). Capacity counts hours and
 * containers; an unknown usage holds (never zero), and only a pass allows the bid. The net low is
 * A×fee − C_high at the current rates and must be above zero. Nothing is read from the bundle's gate
 * result or its stored net.
 */
export function currentTermsReasons(job: Record<string, unknown>, jobId: string, current: CurrentInputs, workload: Workload | null, at: Date):
  { capacity: { code: CurrentTermsCode; detail: string }[]; net: { code: CurrentTermsCode; detail: string }[] } {
  const { inputs, judgments: byJob } = engineInputs(current.inputs);
  const judgments: Record<string, SemanticJudgment[]> = byJob;
  const own = inputs.jobs?.[jobId];
  const capacity = scheduleCapacity({ ...job, jobId }, at.getTime(), inputs, own, current.settings, workload, judgments[jobId] ?? [], judgments).gate;
  const capacityReasons = capacity.status === "pass" ? [] : [{
    code: capacity.reason.startsWith("capacity_hold") ? "capacity_exceeded" as const : "capacity_unconfirmed" as const,
    detail: `지금 운영 입력·설정·작업량으로 다시 계산한 일정·용량 게이트가 ${capacity.status}입니다: ${capacity.reason}`,
  }];
  const money = economicsGate(null, null, own, current.settings, RECOMMENDATION_POLICY);
  const low = money.net?.low ?? null;
  const netReasons = low !== null && signOf(low) > 0 ? [] : [{
    code: "net_payout_unconfirmed" as const,
    detail: low === null
      ? `지금 운영 입력·원가표로 실수령 하한을 계산하지 못했습니다: ${money.gate.reason}`
      : `지금 운영 입력·원가표로 다시 계산한 실수령 하한이 0보다 크지 않습니다(N_low ${low} USDC)`,
  }];
  return { capacity: capacityReasons, net: netReasons };
}
