import type { Candidate, Evaluation, GateId, GateResult, GateStatus, RecommendationPolicy, Visibility } from "../../shared/recommendation";
import { canonical, sha256 } from "./canonical";
import { runJobs, type BoardJob, type BoardRun } from "./collect";

/** A stored meaning judgment for one gate of one job (#69). The plugin never asks a model for one. */
export interface SemanticJudgment {
  /** A gate the engine cannot read from fields, or "lane" (choice "one_off" | "operated"). */
  gateId: "paid_work" | "eligibility" | "delivery_terms" | "lane";
  choice: string;
  source: "router" | "direct" | "manual";
  confidence: number | null;
  reason: string;
  evidenceHash: string;
  at: string;
}

/**
 * Operator inputs (proposed amount, cost ranges, capacity). Their fields belong to a later ticket;
 * until then an evaluation runs with `{ revision: null }` and every economics and capacity gate holds.
 */
export interface OperatorInputs { revision: string | null }

export interface EngineInput {
  run: BoardRun;
  /** The evaluation clock: deadlines are judged against it, not against the run's collection time. */
  evaluatedAt: string;
  criteria: { revision: string; sha256: string } | null;
  inputs: OperatorInputs;
  /** Judgments by jobId. */
  judgments: Record<string, SemanticJudgment[]>;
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

function evaluateJob(job: BoardJob, list: SemanticJudgment[], at: number, policy: RecommendationPolicy): Candidate {
  const missing = FIELDS.filter((field) => field === "requiresVerifiable" ? flag(job, field) === null : text(job, field) === null)
    .map((field) => ({ field, reason: "보드 응답에 없음" }));
  const status = text(job, "status");
  const token = text(job, "budgetToken");
  const budget = text(job, "budgetAmount");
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

  const deadlines = (["entriesCloseAt", "quoteDeadlineAt"] as const).map((field) => [field, text(job, field)] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => entry[1] !== null);
  const unreadable = deadlines.find(([, value]) => Number.isNaN(Date.parse(value)));
  const passed = deadlines.find(([, value]) => Date.parse(value) <= at);
  if (passed) gates.push(gate("schedule_capacity", "exclude", "structured", `마감 경과: ${passed[0]} ${passed[1]}`));
  else if (unreadable) gates.push(gate("schedule_capacity", "hold", "structured", `마감 시각 해석 불가: ${unreadable[0]}`, ["공고 마감 확인"]));
  else gates.push(gate("schedule_capacity", "hold", "policy",
    `용량 확인 필요: Myself 진행 중 약정 전체 입력 확인 없음(capacityComplete=false)${deadlines.length === 0 ? ", 일반 마감 없음은 마감 없음이 아님" : ""}`,
    ["확정 배정·pending 입찰 일정", "Myself 진행 중 약정 전체 입력 확인"]));

  gates.push(semantic("delivery_terms", list, "납품·검수·지급 조건"));

  gates.push(gate("economics", "hold", "policy",
    budget === null ? "금액 불명: 공고 예산 없음, 제안 예정액(A) 필요" : `제안 예정액(A) 필요: 공고 예산(${budget}${token ? ` ${token}` : ""})은 A로 쓰지 않음`,
    ["제안 예정액 A와 출처", "비용 low/base/high 견적"]));

  const outcome: GateStatus = gates.some((entry) => entry.status === "exclude") ? "exclude" : gates.some((entry) => entry.status === "hold") ? "hold" : "pass";
  const lane = judgment(list, "lane");
  return {
    jobId: job.jobId, title: text(job, "title"), visibility: visibility(job), jobKind: text(job, "jobKind"), jobStatus: status,
    budgetAmount: budget, budgetToken: token, outcome, lane: lane && (lane.choice === "one_off" || lane.choice === "operated") ? lane.choice : null,
    gateResults: gates, missing, amountSource: null, A: null, costLow: null, costBase: null, costHigh: null, netLow: null, netBase: null, netHigh: null,
    competition: "unknown", buyerHistory: "unknown", followup: "unknown", capacityScenario: null,
    decisionRecord: list.map((entry) => `${entry.gateId}:${entry.choice}:${entry.source}:${entry.evidenceHash}`).sort(),
    sortKey: null, rank: null, overlappingRangeWarning: false,
  };
}

const order: Record<GateStatus, number> = { pass: 0, hold: 1, exclude: 2 };

/**
 * recommendation-v1 as a pure function of its inputs. The clock is the given evaluation time, so the
 * same inputs always give the same output and the same outputHash.
 */
export function evaluate(input: EngineInput): Evaluation {
  const { run, evaluatedAt, criteria, inputs, judgments, policy } = input;
  const at = Date.parse(evaluatedAt);
  const rows = runJobs(run).map((job) => evaluateJob(job, judgments[job.jobId] ?? [], at, policy))
    .sort((a, b) => order[a.outcome] - order[b.outcome] || compare(a.jobId, b.jobId));
  const inputHash = sha256(canonical({ run: { runId: run.runId, contentHash: run.contentHash, finishedAt: run.finishedAt }, evaluatedAt, criteria, inputs, judgments, policy }));
  const counts = { pass: 0, hold: 0, exclude: 0 };
  rows.filter((row) => row.visibility === "public").forEach((row) => { counts[row.outcome] += 1; });
  const body = {
    policyVersion: policy.version, gateTableVersion: policy.gateTableVersion, criteria, inputHash, evaluatedAt, counts,
    candidates: {
      public: rows.filter((row) => row.visibility === "public"),
      private: rows.filter((row) => row.visibility === "private"),
      quote: rows.filter((row) => row.visibility === "quote"),
    },
  };
  return { ...body, outputHash: sha256(canonical(body)) };
}
