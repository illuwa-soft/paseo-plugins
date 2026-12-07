import { displayDecimal } from "../shared/decimal";
import { RECOMMENDATION_POLICY, type Candidate, type Evaluation, type GateId, type GateStatus, type PartialReason, type ProfileRecommendations, type RunMeta, type Visibility } from "../shared/recommendation";

export type StatusColor = "statusSuccess" | "statusWarning" | "statusDanger";

const outcomes: Record<GateStatus, { label: string; color: StatusColor }> = {
  pass: { label: "통과", color: "statusSuccess" },
  hold: { label: "보류", color: "statusWarning" },
  exclude: { label: "제외", color: "statusDanger" },
};
export function outcomeLabel(status: GateStatus): { label: string; color: StatusColor } {
  return outcomes[status];
}

const gates: Record<GateId, string> = {
  paid_work: "유료 실체·최신 상태",
  currency: "통화",
  eligibility: "자격·검증",
  schedule_capacity: "일정·용량",
  delivery_terms: "납품·검수·지급",
  economics: "경제성",
};
export function gateLabel(id: GateId): string { return gates[id]; }

const judgmentSources: Record<string, string> = { router: "판정 라우터", direct: "직접 판단", manual: "운영자 입력" };
export function sourceLabel(source: string): string {
  if (source === "structured") return "보드 필드";
  if (source === "policy") return "정책";
  if (source.startsWith("judgment:")) return `저장된 판정(${judgmentSources[source.slice(9)] ?? source.slice(9)})`;
  return source;
}

const partials: Record<PartialReason, string> = {
  repeated_page: "반복 페이지",
  http_error: "HTTP 오류",
  network_error: "통신 오류",
  parse_error: "응답 해석 실패",
  page_limit: "페이지 상한 도달",
};
export function partialLabel(run: Pick<RunMeta, "complete" | "partialReasons">): string {
  return run.complete ? "전체 수집" : `부분 수집 · ${run.partialReasons.map((reason) => partials[reason]).join(", ")}`;
}

const errors: Record<NonNullable<ProfileRecommendations["error"]>, string> = {
  "vault-locked": "Bitwarden이 잠겨 보드를 조회하지 못했습니다. 이전 run을 표시합니다.",
  "collect-failed": "보드를 새로 수집하지 못했습니다. 이전 run을 표시합니다.",
  "store-failed": "수집한 run을 저장하지 못했습니다. 이전 run을 표시합니다.",
};
export function errorLabel(error: ProfileRecommendations["error"]): string | null {
  return error ? errors[error] : null;
}

function time(at: string): string {
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? at : new Date(parsed).toLocaleString("ko-KR");
}

/** The run's metadata as display lines: identity and time, collection result, hashes and versions. */
export function runLines(run: RunMeta): string[] {
  const failed = run.pages.filter((page) => page.status !== 200).map((page) => `offset ${page.offset}: ${page.status ?? "응답 없음"}${page.marketError?.code ? `(${page.marketError.code})` : ""}`);
  return [
    `run ${run.runId.slice(0, 8)} · 조회 ${time(run.startedAt)} ~ ${time(run.finishedAt)}`,
    `${partialLabel(run)} · GET ${run.pages.length}페이지 · 잡 ${run.jobs}건${failed.length ? ` · 실패 ${failed.join(", ")}` : ""}`,
    `원문 hash ${run.contentHash.slice(0, 12)} · 정책 ${run.policyVersion} · 판정표 ${run.gateTableVersion}`,
    `비용표 ${run.costTableVersion} · 기준 ${run.criteria ? `${run.criteria.revision}(${run.criteria.sha256.slice(0, 12)})` : "스냅샷 없음"}`,
    economicsLine(run.economics ?? null),
  ];
}

/** The rate and capacity settings the run stored, so a reader sees which values the ranking used. */
export function economicsLine(economics: RunMeta["economics"]): string {
  if (!economics) return "단가 설정 스냅샷 없음: 설정 화면의 단가는 다음 보드 수집 run부터 반영됩니다";
  const value = (text: string | null, unit: string) => text === null ? "설정 없음" : `${text}${unit}`;
  return `단가표 ${economics.costTableVersion || "버전 없음"}(${economics.sha256.slice(0, 12)}) · 시간단가 ${value(economics.hourlyRate, " USDC")}`
    + ` · 단가 ${economics.rates.length}개 · 가용 ${value(economics.availableHours, "시간")} · 컨테이너 한도 ${value(economics.containerLimit, "")}`;
}

const lanes: Record<string, string> = { one_off: "일회성", operated: "운영형" };
export function laneLabel(lane: string | null): string { return lane ? lanes[lane] ?? lane : "lane 미분류"; }

type Tone = StatusColor | "foregroundMuted";
const competitions: Record<Candidate["competition"], { label: string; color: Tone }> = {
  low: { label: "경쟁 낮음", color: "statusSuccess" },
  high: { label: "경쟁 높음", color: "statusWarning" },
  unknown: { label: "경쟁 미확인", color: "foregroundMuted" },
};
export function competitionLabel(value: Candidate["competition"]): { label: string; color: Tone } { return competitions[value]; }

export function buyerHistoryLabel(value: Candidate["buyerHistory"]): string {
  return value === "positive" ? "구매 이력 확인(완료·지급 있음, 미해결 분쟁 없음)" : "구매 이력 미확인";
}

const followups: Record<Candidate["followup"], string> = { strong: "후속 강함", weak: "후속 약함", none: "후속 없음", unknown: "후속 미확인" };
export function followupLabel(value: Candidate["followup"]): string { return followups[value]; }

const usdc = (value: string) => `${displayDecimal(value)} USDC`;
const amountSources: Record<string, string> = { proposed: "제안 예정액", existing_bid: "기존 입찰액" };

/** Amount, cost and net payout lines; values are exact decimals, rounded to cents only here. */
export function moneyLines(row: Pick<Candidate, "A" | "amountSource" | "costLow" | "costBase" | "costHigh" | "netLow" | "netBase" | "netHigh">): string[] {
  if (row.A === null) return ["실수령 순위 없음: 제안 예정액(A) 없음, 공고 예산은 A로 쓰지 않음"];
  const lines = [`A ${usdc(row.A)}(${amountSources[row.amountSource ?? ""] ?? "출처 없음"})`];
  if (row.costLow === null || row.costBase === null || row.costHigh === null) return [...lines, "비용 불명: 실수령 계산 없음"];
  lines.push(`비용 ${usdc(row.costLow)} ~ ${usdc(row.costHigh)} (base ${usdc(row.costBase)})`);
  if (row.netLow !== null && row.netBase !== null && row.netHigh !== null) {
    lines.push(`실수령 N ${usdc(row.netLow)} ~ ${usdc(row.netHigh)} (base ${usdc(row.netBase)}) · 선정·검수 통과 조건부 추정`);
  }
  return lines;
}

export const OVERLAP_NOTE = "확실한 우열 아님: 인접 후보와 실수령 범위가 겹침";

/** The rank badge of a pass row, e.g. "일회성 1위"; null for a row without a rank. */
export function rankText(row: Pick<Candidate, "rank" | "lane">): string | null {
  return row.rank === null ? null : `${laneLabel(row.lane)} ${row.rank}위`;
}

/** The evidence line under a row: competition, buyer history and follow-up, never a bonus without evidence. */
export function evidenceLine(row: Pick<Candidate, "competition" | "buyerHistory" | "followup">): string {
  return [competitionLabel(row.competition).label, buyerHistoryLabel(row.buyerHistory), followupLabel(row.followup)].join(" · ");
}

export function budgetText(row: Pick<Candidate, "budgetAmount" | "budgetToken">): string {
  if (row.budgetAmount === null) return "예산 없음(보드 응답에 없음)";
  return `예산 ${row.budgetAmount} ${row.budgetToken ?? "통화 없음"}`;
}

/** The first hold or exclude reason, which is what a row shows before it is expanded. */
export function headline(row: Pick<Candidate, "outcome" | "gateResults">): string {
  const decisive = row.gateResults.find((gate) => gate.status === row.outcome && row.outcome !== "pass");
  return decisive ? `${gateLabel(decisive.id)}: ${decisive.reason}` : "모든 조건 통과";
}

const visibilityTitles: Record<Visibility, string> = {
  public: "공개 표준 후보",
  private: "비공개 에이전트 가시성 항목",
  quote: "견적 요청 전용 항목",
};

export interface Section { key: string; title: string; color: StatusColor | null; rows: Candidate[] }

/**
 * Public candidates grouped pass, hold, exclude, then private-agent and quote-only items in their
 * own sections, so they are never read as public standard candidates.
 */
export function sections(evaluation: Evaluation): Section[] {
  const groups: Section[] = (["pass", "hold", "exclude"] as const).map((status) => ({
    key: `public:${status}`,
    title: `${visibilityTitles.public} · ${outcomes[status].label} ${evaluation.candidates.public.filter((row) => row.outcome === status).length}`,
    color: outcomes[status].color,
    rows: evaluation.candidates.public.filter((row) => row.outcome === status),
  }));
  const apart = (["private", "quote"] as const).filter((key) => evaluation.candidates[key].length > 0)
    .map((key) => ({ key, title: `${visibilityTitles[key]} ${evaluation.candidates[key].length}`, color: null, rows: evaluation.candidates[key] }));
  return [...groups, ...apart];
}

export const EMPTY_RUN_NOTE = `아직 수집한 run이 없습니다. 활성 프로필은 ${RECOMMENDATION_POLICY.refreshMs / 60_000}분마다 보드를 수집합니다.`;

export const RECOMMENDATION_NOTE = "추천은 조사 우선순위이며 입찰 승인이 아닙니다. 이 목록에서는 입찰하지 않습니다.";
