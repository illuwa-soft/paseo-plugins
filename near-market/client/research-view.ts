import { displayDecimal } from "../shared/decimal";
import type { InputBlockCode, ResearchBudget, ResearchCost, ResearchStartResult, Safeguard } from "../shared/research";
import type { StatusColor } from "./recommendation-view";

const safeguards: Record<Safeguard, string> = {
  isolated_filesystem: "격리 파일시스템",
  tool_allowlist: "도구 allowlist",
  network_blocked: "네트워크 차단(사전 지정 공개 GET만)",
  cost_reservation: "비용 계량·사전 예약",
  time_hard_stop: "시간 hard stop",
  no_write_credentials: "쓰기 credential 부재",
};
export function safeguardLabel(id: Safeguard): string { return safeguards[id]; }

const inputs: Record<InputBlockCode, string> = {
  criteria_snapshot_missing: "기준 원문 스냅샷 없음",
  criteria_snapshot_invalid: "기준 원문 스냅샷 형식 오류",
  criteria_hash_mismatch: "기준 원문 hash 불일치",
  criteria_contains_secret: "기준 원문에 비밀값 형태 문자열",
  run_missing: "추천 run 없음",
  job_not_in_run: "최신 run에 잡 없음",
  amount_missing: "제안 예정액(A) 없음",
  budget_missing: "남은 선정 전 예산 없음",
  hourly_rate_missing: "공통 시간단가 없음",
  budget_exhausted: "조사비 상한 0: 예약할 비용 없음",
  bundle_contains_secret: "잡 원문·입력에 비밀값 형태 문자열",
};
export function inputBlockLabel(code: InputBlockCode): string { return inputs[code]; }

const usdc = (value: string) => `${displayDecimal(value)} USDC`;

/** The cap and the spent, reserved and remaining amounts; exact decimals rounded to cents only here. */
export function costLine(cost: ResearchCost): string {
  return `조사비 상한 ${usdc(cost.capUSDC)} · 이미 든 비용 ${usdc(cost.incurredUSDC)} · 예약 ${usdc(cost.reservedUSDC)} · 남은 비용 ${usdc(cost.remainingUSDC)}`;
}

export interface ResearchView {
  title: string;
  color: StatusColor;
  lines: string[];
  /** The research agent to open, when one exists. */
  agentId: string | null;
}

/** What the screen shows for a research start answer. Nothing here is a bid or an approval. */
export function researchView(result: ResearchStartResult): ResearchView {
  switch (result.status) {
    case "unknown-profile":
      return { title: "조사 맡기기 불가: 프로필을 찾지 못했습니다", color: "statusDanger", lines: [], agentId: null };
    case "blocked_input":
      return { title: "조사 시작 안 함 (blocked_input)", color: "statusDanger", agentId: null,
        lines: result.reasons.map(({ code, detail }) => `${inputBlockLabel(code)}: ${detail}`) };
    case "blocked_capability":
      return { title: "조사 에이전트 만들지 않음 (blocked_capability)", color: "statusDanger", agentId: null,
        lines: [`부족한 보호 장치: ${result.missing.map(safeguardLabel).join(", ")}`, costLine(result.cost), `bundle ${result.bundleHash.slice(0, 12)}`] };
    case "started":
      return { title: "조사 에이전트를 시작했습니다", color: "statusSuccess", agentId: result.agentId,
        lines: [costLine(result.cost), `bundle ${result.bundleHash.slice(0, 12)}`] };
    case "existing": {
      const states = {
        starting: { title: "같은 입력의 조사가 시작 중입니다", color: "statusWarning" },
        running: { title: "같은 입력의 조사가 이미 진행 중입니다", color: "statusSuccess" },
        checkpoint: { title: "같은 입력의 조사가 진행 중입니다: 60분 중간 판단 기록됨", color: "statusSuccess" },
        interrupted: { title: "같은 입력의 조사가 중단됐습니다: 자동으로 다시 시작하지 않습니다", color: "statusWarning" },
        failed: { title: "같은 입력의 조사 시작이 실패했습니다: 자동으로 다시 시작하지 않습니다", color: "statusDanger" },
        result: { title: "같은 입력의 조사 결과가 등록돼 있습니다", color: "statusSuccess" },
      } as const;
      return { ...states[result.state], agentId: result.agentId, lines: [costLine(result.cost), `bundle ${result.bundleHash.slice(0, 12)}`] };
    }
  }
}

/** The stored remaining pre-award budget as one line. */
export function budgetLine(budget: ResearchBudget | null): string {
  if (!budget || budget.remainingPreAwardBudget === null) return "남은 선정 전 예산 없음: 유료 조사를 시작하지 않습니다";
  return `남은 선정 전 예산 ${usdc(budget.remainingPreAwardBudget)}${budget.updatedAt ? ` · 저장 ${budget.updatedAt}` : ""}`;
}

/** The research button appears on pass and hold rows; an excluded candidate is not worth research spend. */
export function canResearch(outcome: "pass" | "hold" | "exclude"): boolean { return outcome !== "exclude"; }
