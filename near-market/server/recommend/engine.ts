import type { Candidate, Evaluation, GateId, GateResult, GateStatus, RecommendationPolicy, Visibility } from "../../shared/recommendation";
import type { CostLine, EconomicsSnapshot, JobInputs, MyselfInputs, SemanticJudgment } from "../../shared/economics";
import { compareDecimal, displayDecimal, multiplyDecimal, signOf, subtractDecimal, sumDecimal } from "../../shared/decimal";
import { canonical, sha256 } from "./canonical";
import { runJobs, type BoardJob, type BoardRun } from "./collect";

export type { SemanticJudgment } from "../../shared/economics";

/** The part of one job's stored inputs the engine reads; judgments arrive apart, by jobId. */
export type EngineJobInputs = Pick<JobInputs, "amount" | "amountSource" | "costs" | "competition" | "buyerHistory">;

/**
 * Operator inputs as one revision: per-job amount, costs and evidence, and the Myself commitments.
 * `{ revision: null }` alone means none were saved, so every economics and capacity gate holds.
 */
export interface OperatorInputs {
  revision: string | null;
  jobs?: Record<string, EngineJobInputs>;
  myself?: Pick<MyselfInputs, "commitments" | "complete" | "confirmedAt"> | null;
}

/**
 * The agent's own load that a newly won job would share hours with: its valid pending bids and its
 * confirmed assignments, read by the poller under the verified key. `complete` is false when that
 * read cannot be trusted as the whole list (stale, unverified identity, failed or partial read),
 * and then every capacity gate holds.
 */
export interface Workload {
  complete: boolean;
  /** Why the list is incomplete, in Korean; null when complete. */
  reason: string | null;
  items: { kind: "bid" | "assignment"; ref: string; jobId: string | null }[];
}

export interface EngineInput {
  run: BoardRun;
  /** The evaluation clock: deadlines are judged against it, not against the run's collection time. */
  evaluatedAt: string;
  criteria: { revision: string; sha256: string } | null;
  inputs: OperatorInputs;
  /** Judgments by jobId. */
  judgments: Record<string, SemanticJudgment[]>;
  /** The rate and capacity settings copied into the run; null when the run has none. */
  economics?: EconomicsSnapshot | null;
  /** The agent's pending bids and confirmed assignments; absent means they were not read. */
  workload?: Workload | null;
  policy: RecommendationPolicy;
}

const text = (job: BoardJob, key: string): string | null => {
  const value = job[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
};
const flag = (job: BoardJob, key: string): boolean | null => {
  const value = job[key];
  return typeof value === "boolean" ? value : null;
};

function visibility(job: BoardJob): Visibility {
  if (text(job, "invitedAgentId") || text(job, "quoteState") || text(job, "pricingPlanId")) return "quote";
  return flag(job, "isPrivate") === true ? "private" : "public";
}

/** The latest judgment for a gate; ties on time fall back to the evidence hash so order never matters. */
function judgment(list: SemanticJudgment[], gateId: SemanticJudgment["gateId"]): SemanticJudgment | undefined {
  return list.filter((entry) => entry.gateId === gateId)
    .sort((a, b) => a.at === b.at ? compare(a.evidenceHash, b.evidenceHash) : compare(a.at, b.at)).at(-1);
}

/** Code-unit order, which unlike localeCompare does not depend on the host's locale. */
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

const isStatus = (choice: string): choice is GateStatus => choice === "pass" || choice === "hold" || choice === "exclude";

function gate(id: GateId, status: GateStatus, source: string, reason: string, next: string[] = []): GateResult {
  return { id, status, source, reason, next: status === "hold" ? next : [] };
}

/** A gate that only a stored judgment can move; without one it holds, asking for a meaning judgment. */
function semantic(id: GateId, list: SemanticJudgment[], subject: string): GateResult {
  const found = judgment(list, id as SemanticJudgment["gateId"]);
  if (found && isStatus(found.choice)) return gate(id, found.choice, `judgment:${found.source}`, found.reason, [`${subject} 추가 근거`]);
  return gate(id, "hold", "policy", `의미 판정 필요: ${subject}`, [`${subject} 의미 판정`]);
}

const FIELDS = ["title", "status", "jobKind", "budgetAmount", "budgetToken", "minBuilderVerification", "requiresVerifiable"] as const;

type Range = { low: string; base: string; high: string };

const costKindLabels: Record<CostLine["kind"], string> = { token: "토큰", container: "컨테이너", time: "시간", other: "기타 직접비" };
const lineName = (line: CostLine) => `${costKindLabels[line.kind]} ${line.label || line.id}`;

/** The USDC price of one unit of a line, or why it is unknown. "other" lines are already USDC. */
function unitPrice(line: CostLine, economics: EconomicsSnapshot | null): { price: string } | { unknown: string } {
  if (line.kind === "other") return { price: "1" };
  if (!economics) return { unknown: `${lineName(line)}: 단가 설정 스냅샷 없음` };
  if (line.kind === "time") return economics.hourlyRate === null ? { unknown: `${lineName(line)}: 공통 시간단가 설정 없음` } : { price: economics.hourlyRate };
  const rate = economics.rates.find((entry) => entry.id === line.rateId && entry.kind === line.kind);
  return rate ? { price: rate.price } : { unknown: `${lineName(line)}: 단가표에 ${line.rateId ?? "단가"} 없음` };
}

/** C over every line as low/base/high, or the lines whose cost is unknown. Unknown is never zero. */
function costRange(lines: CostLine[], economics: EconomicsSnapshot | null): { range: Range } | { unknown: string[] } {
  if (lines.length === 0) return { unknown: ["비용 견적 없음"] };
  const unknown: string[] = [];
  const parts: Range[] = [];
  for (const line of lines) {
    const price = unitPrice(line, economics);
    if ("unknown" in price) { unknown.push(price.unknown); continue; }
    if (line.low === null || line.base === null || line.high === null) { unknown.push(`${lineName(line)}: 수량 미확인`); continue; }
    parts.push({ low: multiplyDecimal(line.low, price.price), base: multiplyDecimal(line.base, price.price), high: multiplyDecimal(line.high, price.price) });
  }
  if (unknown.length > 0) return { unknown };
  return { range: { low: sumDecimal(parts.map((part) => part.low)), base: sumDecimal(parts.map((part) => part.base)), high: sumDecimal(parts.map((part) => part.high)) } };
}

const usdc = (value: string) => `${displayDecimal(value)} USDC`;
const hours = (value: string) => `${value}시간`;

/** The post-award quantity a candidate adds (time lines in hours, container lines in their unit), at its high estimate. */
function postAward(lines: CostLine[], kind: "time" | "container"): string | null {
  const relevant = lines.filter((line) => line.phase === "post_award" && line.kind === kind);
  if (relevant.some((line) => line.high === null)) return null;
  return sumDecimal(relevant.map((line) => line.high as string));
}

const SCHEDULE_NEXT = ["본문 납품 기한 또는 제안 납품기간·선정 가능 기간의 일정 의미 판정"];

/**
 * The schedule and capacity gate. A passed entry or quote deadline, or a stored schedule judgment that
 * excludes (e.g. a passed delivery deadline in the body), excludes. Otherwise it holds until the Myself
 * list is confirmed complete and the settings give limits; with them it checks the scenario where every
 * commitment and this candidate are selected at once, at the candidate's high estimate. Hours that fit
 * are not evidence of delivery in time, so it passes only with a stored schedule judgment that passes,
 * and only when every pending bid's selection timing and SLA are known the same way.
 */
export function scheduleCapacity(job: BoardJob, at: number, inputs: OperatorInputs, own: EngineJobInputs | undefined,
  economics: EconomicsSnapshot | null, workload: Workload | null, list: SemanticJudgment[],
  judgments: Record<string, SemanticJudgment[]>): { gate: GateResult; scenario: string | null } {
  const deadlines = (["entriesCloseAt", "quoteDeadlineAt"] as const).map((field) => [field, text(job, field)] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => entry[1] !== null);
  const unreadable = deadlines.find(([, value]) => Number.isNaN(Date.parse(value)));
  const passed = deadlines.find(([, value]) => Date.parse(value) <= at);
  const noDeadline = deadlines.length === 0 ? ", 일반 마감 없음은 마감 없음이 아님" : "";
  if (passed) return { gate: gate("schedule_capacity", "exclude", "structured", `마감 경과: ${passed[0]} ${passed[1]}`), scenario: null };
  if (unreadable) return { gate: gate("schedule_capacity", "hold", "structured", `마감 시각 해석 불가: ${unreadable[0]}`, ["공고 마감 확인"]), scenario: null };
  const schedule = judgment(list, "schedule");
  if (schedule?.choice === "exclude") {
    return { gate: gate("schedule_capacity", "exclude", `judgment:${schedule.source}`, `일정 제외: ${schedule.reason}`), scenario: null };
  }
  const myself = inputs.myself;
  if (!myself?.complete) {
    return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: Myself 진행 중 약정 전체 입력 확인 없음(capacityComplete=false)${noDeadline}`,
      ["확정 배정·pending 입찰 일정", "Myself 진행 중 약정 전체 입력 확인"]), scenario: null };
  }
  if (!workload?.complete) {
    const why = workload ? workload.reason ?? "에이전트 입찰·배정 목록 불완전" : "에이전트 입찰·배정 조회 없음";
    return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: ${why}(capacityComplete=false)${noDeadline}`,
      ["에이전트 입찰·배정 목록 재조회", "명의 확인"]), scenario: null };
  }
  if (economics?.availableHours == null) {
    return { gate: gate("schedule_capacity", "hold", "policy", "용량 확인 필요: 가용 시간 설정 없음", ["설정 화면의 가용 시간"]), scenario: null };
  }
  const lines = own?.costs ?? [];
  const added = postAward(lines, "time");
  if (added === null || !lines.some((line) => line.phase === "post_award" && line.kind === "time")) {
    return { gate: gate("schedule_capacity", "hold", "policy", "용량 확인 필요: 이 후보의 선정 후 작업 시간 미확인", ["선정 후 시간 견적(high)"]), scenario: null };
  }
  // Every pending bid may be selected together with this candidate; each needs its own post-award estimate.
  const agentHours: string[] = [];
  const agentContainers: string[] = [];
  for (const item of workload.items) {
    if (item.jobId === job.jobId) continue;
    const label = item.kind === "bid" ? "에이전트 입찰" : "에이전트 배정";
    if (item.jobId === null) {
      return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: ${label} ${item.ref} jobId 없음`, ["입찰·배정의 잡 확인"]), scenario: null };
    }
    const theirs = inputs.jobs?.[item.jobId]?.costs ?? [];
    const time = postAward(theirs, "time");
    if (time === null || !theirs.some((line) => line.phase === "post_award" && line.kind === "time")) {
      return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: ${label} ${item.jobId} 작업 시간 미확인`, [`${item.jobId}의 선정 후 시간 견적(high)`]), scenario: null };
    }
    const boxes = postAward(theirs, "container");
    if (boxes === null) {
      return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: ${label} ${item.jobId} 컨테이너 사용량 미확인`, [`${item.jobId}의 선정 후 컨테이너 견적(high)`]), scenario: null };
    }
    // A pending bid may be selected at any time before its own SLA ends; without a reading of that, the overlap is unknown.
    if (item.kind === "bid" && judgment(judgments[item.jobId] ?? [], "schedule")?.choice !== "pass") {
      return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: ${label} ${item.jobId} 선정 시점·납품 SLA 미확인`,
        [`${item.jobId}의 일정 의미 판정(선정 시점·납품 SLA)`]), scenario: null };
    }
    agentHours.push(time);
    agentContainers.push(boxes);
  }
  const committed = sumDecimal(myself.commitments.map((entry) => entry.hours));
  const agent = sumDecimal(agentHours);
  const total = sumDecimal([committed, agent, added]);
  let scenario = `동시 선정 시 Myself 약정 ${hours(committed)} + 에이전트 입찰·배정 ${hours(agent)} + 이 후보 ${hours(added)} = ${hours(total)}, 가용 ${hours(economics.availableHours)}`;
  if (compareDecimal(total, economics.availableHours) > 0) {
    return { gate: gate("schedule_capacity", "hold", "policy", `capacity_hold: ${scenario} 초과(입찰 자동 철회 없음)`,
      ["가용 시간 확보 또는 약정 종료 확인"]), scenario };
  }
  // Containers are checked as one total whether or not this candidate uses any. A Myself commitment's
  // null is an unknown usage, never zero; only an explicit "0" says it uses none. A job estimate's
  // container lines are counted like its cost: no line is no use, a line without a high is unknown.
  const unknownBoxes = myself.commitments.find((entry) => entry.containerUnits === null);
  if (unknownBoxes) {
    return { gate: gate("schedule_capacity", "hold", "policy", `용량 확인 필요: Myself 약정 ${unknownBoxes.id} 컨테이너 사용량 미확인(0으로 대체하지 않음)`,
      [`Myself 약정 ${unknownBoxes.id}의 컨테이너 수량(사용하지 않으면 0)`]), scenario };
  }
  const container = postAward(lines, "container");
  if (container === null) return { gate: gate("schedule_capacity", "hold", "policy", "용량 확인 필요: 이 후보의 컨테이너 사용량 미확인", ["선정 후 컨테이너 견적(high)"]), scenario };
  const myselfBoxes = myself.commitments.flatMap((entry) => entry.containerUnits === null ? [] : [entry.containerUnits]);
  const used = sumDecimal([...myselfBoxes, ...agentContainers, container]);
  // Zero use fits any limit, so an unset limit only matters once something uses a container.
  if (economics.containerLimit === null && signOf(used) > 0) {
    return { gate: gate("schedule_capacity", "hold", "policy", "용량 확인 필요: 컨테이너 한도 설정 없음", ["설정 화면의 컨테이너 한도"]), scenario };
  }
  if (economics.containerLimit !== null) {
    scenario += ` · 컨테이너 ${used}/${economics.containerLimit}`;
    if (compareDecimal(used, economics.containerLimit) > 0) {
      return { gate: gate("schedule_capacity", "hold", "policy", `capacity_hold: ${scenario} 초과(입찰 자동 철회 없음)`, ["컨테이너 한도 확보 또는 약정 종료 확인"]), scenario };
    }
  }
  if (schedule?.choice !== "pass") {
    // Never inferred from hours alone: an unread delivery deadline or window holds, with the scenario kept for the operator.
    const reason = schedule && isStatus(schedule.choice) ? schedule.reason : `본문 납품 기한(SLA) 또는 제안 납품기간·선정 가능 기간 판정 없음${noDeadline}`;
    return { gate: gate("schedule_capacity", "hold", schedule ? `judgment:${schedule.source}` : "policy", `일정 확인 필요: ${reason}`, SCHEDULE_NEXT), scenario };
  }
  return { gate: gate("schedule_capacity", "pass", "policy", `용량 확인: ${scenario}, 일정: ${schedule.reason}${noDeadline}`), scenario };
}

interface Economics { gate: GateResult; A: string | null; cost: Range | null; net: Range | null }

/** N = A×fee − C at low/base/high. Without A it holds and never borrows the job's budget. */
export function economicsGate(budget: string | null, token: string | null, own: EngineJobInputs | undefined, economics: EconomicsSnapshot | null,
  policy: RecommendationPolicy): Economics {
  const amount = own?.amount ?? null;
  const priced = own ? costRange(own.costs, economics) : null;
  const cost = priced && "range" in priced ? priced.range : null;
  if (amount === null) {
    return { A: null, cost, net: null, gate: gate("economics", "hold", "policy",
      budget === null ? "금액 불명: 공고 예산 없음, 제안 예정액(A) 필요" : `제안 예정액(A) 필요: 공고 예산(${budget}${token ? ` ${token}` : ""})은 A로 쓰지 않음`,
      ["제안 예정액 A와 출처", "비용 low/base/high 견적"]) };
  }
  if (!cost) {
    const unknown = priced && "unknown" in priced ? priced.unknown : ["비용 견적 없음"];
    return { A: amount, cost: null, net: null, gate: gate("economics", "hold", "policy", `비용 불명: ${unknown.join(", ")}(0으로 대체하지 않음)`,
      ["비용 low/base/high 견적과 단가"]) };
  }
  const fee = multiplyDecimal(amount, policy.feeMultiplier);
  const net = { low: subtractDecimal(fee, cost.high), base: subtractDecimal(fee, cost.base), high: subtractDecimal(fee, cost.low) };
  const range = `N ${usdc(net.low)}..${usdc(net.high)}(base ${usdc(net.base)})`;
  if (signOf(net.low) > 0) return { A: amount, cost, net, gate: gate("economics", "pass", "policy", `실수령 하한 0 초과: ${range}`) };
  if (signOf(net.high) <= 0) {
    return { A: amount, cost, net, gate: gate("economics", "exclude", "policy", `경제성 제외: 상한 N_high=${net.high} ≤ 0, 후속 약속으로 손실 상쇄 안 함`) };
  }
  return { A: amount, cost, net, gate: gate("economics", "hold", "policy", `실수령 범위가 0을 걸침: ${range}`, ["비용 견적 축소 근거 또는 제안 예정액 조정"]) };
}

function competitionOf(own: EngineJobInputs | undefined, policy: RecommendationPolicy): Candidate["competition"] {
  const evidence = own?.competition;
  if (!evidence) return "unknown";
  return evidence.count <= policy.competitionLowMax ? "low" : "high";
}

/** Positive only when completed, paid and open disputes are all known and good (#65). */
function buyerHistoryOf(own: EngineJobInputs | undefined): Candidate["buyerHistory"] {
  const history = own?.buyerHistory;
  if (!history || history.completed === null || history.paid === null || history.openDisputes === null) return "unknown";
  return history.completed > 0 && history.paid > 0 && history.openDisputes === 0 ? "positive" : "unknown";
}

function evaluateJob(job: BoardJob, list: SemanticJudgment[], at: number, inputs: OperatorInputs, economics: EconomicsSnapshot | null,
  workload: Workload | null, policy: RecommendationPolicy, judgments: Record<string, SemanticJudgment[]>): Candidate {
  const missing = FIELDS.filter((field) => field === "requiresVerifiable" ? flag(job, field) === null : text(job, field) === null)
    .map((field) => ({ field, reason: "보드 응답에 없음" }));
  const status = text(job, "status");
  const token = text(job, "budgetToken");
  const budget = text(job, "budgetAmount");
  const own = inputs.jobs?.[job.jobId];
  const gates: GateResult[] = [];

  if (status === null) gates.push(gate("paid_work", "hold", "structured", "공고 상태 없음", ["최신 공고 상세로 상태 확인"]));
  else if (flag(job, "isTestRun") === true) gates.push(gate("paid_work", "exclude", "structured", "테스트 실행 공고(isTestRun)는 유료 작업이 아님"));
  else if (status !== "open" && status !== "filling") gates.push(gate("paid_work", "exclude", "structured", `모집 중이 아닌 상태: ${status}`));
  else gates.push(semantic("paid_work", list, "실제 납품물과 작업 대가"));

  if (token === null) gates.push(gate("currency", "hold", "structured", "통화(budgetToken) 없음", ["공고 통화 확인"]));
  else if (token === policy.passCurrency) gates.push(gate("currency", "pass", "structured", `${token}`));
  else gates.push(gate("currency", "exclude", "structured", `${policy.passCurrency}가 아닌 통화(${token}): 순수령 계산으로 우회 불가`));

  const level = text(job, "minBuilderVerification");
  const verifiable = flag(job, "requiresVerifiable");
  const body = judgment(list, "eligibility");
  if (body?.choice === "exclude") gates.push(gate("eligibility", "exclude", `judgment:${body.source}`, body.reason));
  else if (level === null || verifiable === null) {
    gates.push(gate("eligibility", "hold", "structured", "구조화 자격 필드 없음(minBuilderVerification·requiresVerifiable)", ["공고 자격 조건 확인"]));
  } else if (level !== "none" || verifiable) {
    const required = [level !== "none" ? `${level} 배지` : null, verifiable ? "verifiable 산출" : null].filter(Boolean).join("·");
    gates.push(gate("eligibility", "hold", "structured", `자격 미확인: ${required} 요구, 수행 주체 증거 없음`, ["수행 주체의 검증 배지·verifiable 능력 증거"]));
  } else gates.push(semantic("eligibility", list, "본문 자격 조건"));

  const capacity = scheduleCapacity(job, at, inputs, own, economics, workload, list, judgments);
  gates.push(capacity.gate);

  const terms = semantic("delivery_terms", list, "납품·검수·지급 조건");
  const disputes = own?.buyerHistory?.openDisputes ?? 0;
  // A confirmed open dispute sends the payment terms back for review; it never labels the buyer.
  gates.push(terms.status === "pass" && disputes > 0
    ? gate("delivery_terms", "hold", "policy", `확인된 미해결 분쟁 ${disputes}건: 지급 조건 재검토`, ["지급 조건·분쟁 경과 확인"])
    : terms);

  const money = economicsGate(budget, token, own, economics, policy);
  const lane = judgment(list, "lane");
  const laneChoice = lane && (lane.choice === "one_off" || lane.choice === "operated") ? lane.choice : null;
  // Net payouts are compared only within a lane, so a row with no lane judgment has nothing to rank against.
  gates.push(money.gate.status === "pass" && laneChoice === null
    ? gate("economics", "hold", "policy", `lane 미분류: ${money.gate.reason}, 순위 비교에는 lane 판정(일회성·운영형) 필요`, ["lane 판정"])
    : money.gate);

  const outcome: GateStatus = gates.some((entry) => entry.status === "exclude") ? "exclude" : gates.some((entry) => entry.status === "hold") ? "hold" : "pass";
  const followup = judgment(list, "followup");
  return {
    jobId: job.jobId, title: text(job, "title"), visibility: visibility(job), jobKind: text(job, "jobKind"), jobStatus: status,
    budgetAmount: budget, budgetToken: token, outcome, lane: laneChoice,
    gateResults: gates, missing, amountSource: money.A === null ? null : own?.amountSource ?? null, A: money.A,
    costLow: money.cost?.low ?? null, costBase: money.cost?.base ?? null, costHigh: money.cost?.high ?? null,
    netLow: money.net?.low ?? null, netBase: money.net?.base ?? null, netHigh: money.net?.high ?? null,
    competition: competitionOf(own, policy), buyerHistory: buyerHistoryOf(own),
    followup: followup && (followup.choice === "strong" || followup.choice === "weak" || followup.choice === "none") ? followup.choice : "unknown",
    capacityScenario: capacity.scenario,
    decisionRecord: list.map((entry) => `${entry.gateId}:${entry.choice}:${entry.source}:${entry.evidenceHash}`).sort(),
    sortKey: null, rank: null, overlappingRangeWarning: false, tieNote: null,
  };
}

const order: Record<GateStatus, number> = { pass: 0, hold: 1, exclude: 2 };
const laneOrder = ["one_off", "operated"] as const;
const followupOrder: Record<Candidate["followup"], number> = { strong: 0, weak: 1, none: 2, unknown: 2 };

/**
 * The tie-break keys after the net payout, in policy order. Each says how two rows compare on it
 * (negative when `a` goes first) and how a tie decided there is explained.
 */
const tieBreaks: { note: string; compare: (a: Candidate, b: Candidate) => number }[] = [
  { note: "N_low 동률, N_base가 높은 후보 우선", compare: (a, b) => compareDecimal(b.netBase as string, a.netBase as string) },
  { note: "실수령 동률, 확인된 긍정 구매 이력 우선", compare: (a, b) => Number(b.buyerHistory === "positive") - Number(a.buyerHistory === "positive") },
  { note: "실수령·구매 이력 동률, 경쟁 낮음 우선(높음·미확인은 가점 없음)", compare: (a, b) => Number(b.competition === "low") - Number(a.competition === "low") },
  { note: "실수령·구매 이력·경쟁 동률, 후속 강도 순", compare: (a, b) => followupOrder[a.followup] - followupOrder[b.followup] },
  { note: "모든 기준 동률, jobId 오름차순", compare: (a, b) => compare(a.jobId, b.jobId) },
];

/** recommendation-v1 order: N_low desc, N_base desc, buyer history, low competition, follow-up strength, jobId. */
function byPolicy(a: Candidate, b: Candidate): number {
  const first = compareDecimal(b.netLow as string, a.netLow as string);
  if (first !== 0) return first;
  for (const key of tieBreaks) {
    const result = key.compare(a, b);
    if (result !== 0) return result;
  }
  return 0;
}

const overlaps = (a: Candidate, b: Candidate) =>
  compareDecimal(a.netLow as string, b.netHigh as string) <= 0 && compareDecimal(b.netLow as string, a.netHigh as string) <= 0;

/**
 * Ranks pass rows of one visibility within each lane and returns every row in display order:
 * ranked rows lane by lane, then hold and exclude rows by jobId. A pass row always has a net range,
 * since economics passes only with one. Adjacent ranked rows whose net ranges overlap both carry
 * the "not a clear lead" warning.
 */
function rank(rows: Candidate[]): Candidate[] {
  const ranked: Candidate[] = [];
  for (const lane of laneOrder) {
    const group = rows.filter((row) => row.outcome === "pass" && row.lane === lane).sort(byPolicy);
    group.forEach((row, index) => {
      row.rank = index + 1;
      row.sortKey = [`lane:${lane}`, `netLow:${row.netLow}`, `netBase:${row.netBase}`, `buyerHistory:${row.buyerHistory}`,
        `competition:${row.competition}`, `followup:${row.followup}`, `jobId:${row.jobId}`];
      const above = group[index - 1];
      if (!above) return;
      if (compareDecimal(above.netLow as string, row.netLow as string) === 0) {
        row.tieNote = tieBreaks.find((key) => key.compare(above, row) !== 0)?.note ?? tieBreaks.at(-1)!.note;
      }
      if (overlaps(above, row)) { above.overlappingRangeWarning = true; row.overlappingRangeWarning = true; }
    });
    ranked.push(...group);
  }
  const rest = rows.filter((row) => row.outcome !== "pass").sort((a, b) => order[a.outcome] - order[b.outcome] || compare(a.jobId, b.jobId));
  return [...ranked, ...rest];
}

/**
 * recommendation-v1 as a pure function of its inputs. The clock is the given evaluation time, so the
 * same inputs always give the same output and the same outputHash.
 */
export function evaluate(input: EngineInput): Evaluation {
  const { run, evaluatedAt, criteria, inputs, judgments, policy } = input;
  const economics = input.economics ?? null;
  const at = Date.parse(evaluatedAt);
  const workload = input.workload ?? null;
  const rows = runJobs(run).map((job) => evaluateJob(job, judgments[job.jobId] ?? [], at, inputs, economics, workload, policy, judgments));
  const inputHash = sha256(canonical({ run: { runId: run.runId, contentHash: run.contentHash, finishedAt: run.finishedAt }, evaluatedAt, criteria, inputs, judgments, economics, workload, policy }));
  const of = (key: Visibility) => rank(rows.filter((row) => row.visibility === key));
  const counts = { pass: 0, hold: 0, exclude: 0 };
  rows.filter((row) => row.visibility === "public").forEach((row) => { counts[row.outcome] += 1; });
  const body = {
    policyVersion: policy.version, gateTableVersion: policy.gateTableVersion, criteria, inputHash,
    inputsRevision: inputs.revision === null ? null : Number(inputs.revision), evaluatedAt, counts,
    candidates: { public: of("public"), private: of("private"), quote: of("quote") },
  };
  return { ...body, outputHash: sha256(canonical(body)) };
}
