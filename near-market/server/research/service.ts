import { join } from "node:path";
import { compareDecimal, subtractDecimal } from "../../shared/decimal";
import type { ProfileRecommendations } from "../../shared/recommendation";
import {
  missingSafeguards, researchCostCap, researchScope, type InputBlockCode, type ResearchBudget, type ResearchCost, type ResearchScope, type ResearchStartResult,
} from "../../shared/research";
import type { Host } from "../agent";
import { canonical } from "../recommend/canonical";
import type { Workload } from "../recommend/engine";
import { economicsSnapshotOf, type RecommendationDeps } from "../recommend/service";
import { RunStore } from "../recommend/store";
import { buildBundle, dedupeOf, findJob } from "./bundle";
import { unsupportedExecutor, type ExecutorFactory } from "./executor";
import { containsSecret, CRITERIA_SNAPSHOT_FILE, readCriteriaSnapshot } from "./snapshot";
import { BudgetStore, BundleStore, ClaimStore, researchRelative, researchRoot, type Claim } from "./store";

export const RESULT_FILE = "research-result-v1.json";

export interface ResearchDeps {
  /** The recommendation side's read: the profile's latest run meta, its evaluation and the operator inputs. */
  recommendations(handle: string): Promise<ProfileRecommendations | null>;
  /** The directory the recommendation runs of a profile are stored in. */
  runRoot(handle: string): string;
  root?(handle: string): string;
  relative?(handle: string): string;
  now?(): Date;
  /** The rate settings document; the hourly rate is read from it, never written. */
  economics?: RecommendationDeps["economics"];
  /** The agent's pending bids and confirmed assignments as the poller last read them. */
  workload?(handle: string): Promise<Workload | null>;
  /** The profile's workspace, recorded as the research agent's parent workspace. */
  workspace?(handle: string): Promise<string | null>;
  executor?: ExecutorFactory;
}

const ZERO = "0";
const costOf = (capUSDC: string, incurredUSDC: string, reservedUSDC: string): ResearchCost =>
  ({ capUSDC, incurredUSDC, reservedUSDC, remainingUSDC: subtractDecimal(subtractDecimal(capUSDC, incurredUSDC), reservedUSDC) });

function existing(claim: Claim): ResearchStartResult {
  return { status: "existing", state: claim.state, agentId: claim.agentId, bundleHash: claim.bundleHash, claimKey: claim.claimKey, cost: claim.cost };
}

/**
 * The research hand-off (#74). It reads stored runs, operator inputs, settings and the criteria
 * snapshot, writes bundles and claims under plugin-data, and makes no market call at all.
 */
export function researchService(deps: ResearchDeps) {
  const root = deps.root ?? researchRoot;
  const relative = deps.relative ?? researchRelative;
  const now = deps.now ?? (() => new Date());
  const executorOf = deps.executor ?? unsupportedExecutor;

  async function start(input: { handle: string; jobId: string; scope?: ResearchScope | undefined }, host: Host): Promise<ResearchStartResult> {
    const profile = await deps.recommendations(input.handle);
    if (!profile) return { status: "unknown-profile" };
    const directory = root(input.handle);
    const reasons: { code: InputBlockCode; detail: string }[] = [];

    const criteria = await readCriteriaSnapshot(directory);
    const run = await new RunStore(deps.runRoot(input.handle)).latest().catch(() => null);
    const found = run ? findJob(run, input.jobId) : null;
    const scope = researchScope.parse(input.scope ?? {});
    const claims = new ClaimStore(directory, now);

    // A claim already taken for this job, criteria and scope answers first: later edits to A, the budget
    // or the rate neither block it nor write another bundle.
    if (criteria.ok && found) {
      const held = await claims.read(dedupeOf(found.job, criteria.criteriaHash, scope).claimKey);
      if (held) return existing(held);
    }

    if (!criteria.ok) {
      const path = join(relative(input.handle), CRITERIA_SNAPSHOT_FILE);
      reasons.push({ code: criteria.code, detail: criteria.code === "criteria_snapshot_missing" ? path : `${path}: ${criteria.detail}` });
    }
    if (!run) reasons.push({ code: "run_missing", detail: "저장된 추천 run 없음" });
    else if (!found) reasons.push({ code: "job_not_in_run", detail: `최신 run ${run.runId.slice(0, 8)}에 ${input.jobId} 없음` });

    const jobInputs = profile.inputs?.jobs[input.jobId] ?? null;
    const amount = jobInputs?.amount ?? null;
    if (amount === null) reasons.push({ code: "amount_missing", detail: "제안 예정액(A)" });
    const budget = await new BudgetStore(directory, now).read();
    const remaining = budget.remainingPreAwardBudget;
    if (remaining === null) reasons.push({ code: "budget_missing", detail: "남은 선정 전 예산" });
    const settings = await economicsSnapshotOf(deps.economics);
    if (!settings || settings.hourlyRate === null) reasons.push({ code: "hourly_rate_missing", detail: "공통 시간단가" });
    const capUSDC = amount !== null && remaining !== null ? researchCostCap({ amount, remainingPreAwardBudget: remaining }) : null;
    // A zero cap leaves nothing to reserve for the next step, so nothing may start.
    if (capUSDC !== null && compareDecimal(capUSDC, ZERO) <= 0) reasons.push({ code: "budget_exhausted", detail: "조사비 상한 0 USDC: 다음 작업 비용을 예약할 수 없음" });
    if (reasons.length > 0 || !criteria.ok || !run || !found || !jobInputs || !settings || capUSDC === null || remaining === null) {
      return { status: "blocked_input", reasons };
    }

    // The evaluation is only evidence for this run when it was computed from it.
    const evaluation = profile.run?.runId === run.runId ? profile.evaluation : null;
    const candidates = evaluation ? [...evaluation.candidates.public, ...evaluation.candidates.private, ...evaluation.candidates.quote] : [];
    const bundle = buildBundle({
      run, job: found.job, page: found.page, evaluation, candidate: candidates.find((row) => row.jobId === input.jobId) ?? null,
      jobInputs, inputsRevision: profile.inputs?.revision ?? null, myself: profile.inputs?.myself ?? null, settings,
      workload: await deps.workload?.(input.handle).catch(() => null) ?? null,
      criteria: { snapshot: criteria.snapshot, criteriaHash: criteria.criteriaHash }, scope, costCapUSDC: capUSDC, remainingPreAwardBudget: remaining,
      workspaceId: await deps.workspace?.(input.handle).catch(() => null) ?? null,
      returnLocation: (claimKey) => join(relative(input.handle), "results", claimKey, RESULT_FILE),
    });
    if (containsSecret(canonical(bundle))) return { status: "blocked_input", reasons: [{ code: "bundle_contains_secret", detail: "잡 원문 또는 입력에 비밀값 형태의 문자열" }] };
    await new BundleStore(directory).save(bundle);

    const { claimKey } = bundle.dedupe;

    // The gate: every safeguard reported as enforced, or no agent at all. A report that fails to arrive enforces nothing.
    const executor = executorOf(host);
    const missing = missingSafeguards(await executor.capabilities().catch(() => null));
    if (missing.length > 0) return { status: "blocked_capability", missing, bundleHash: bundle.bundleHash, claimKey, cost: costOf(capUSDC, ZERO, ZERO) };

    // The whole cap is reserved before the executor starts, so the run can never spend past it.
    const acquired = await claims.acquire(claimKey, { jobId: bundle.dedupe.jobId, snapshotHash: bundle.dedupe.snapshotHash,
      criteriaHash: bundle.dedupe.criteriaHash, scopeHash: bundle.dedupe.scopeHash }, bundle.bundleHash, costOf(capUSDC, ZERO, capUSDC));
    if (!acquired.won) return existing(acquired.claim);
    let agentId: string;
    try {
      ({ agentId } = await executor.start(bundle, { claimKey, returnPath: join(directory, "results", claimKey, RESULT_FILE) }));
    } catch {
      // A failed start is not restarted automatically; the claim keeps the key until a later resume decides.
      return existing(await claims.update(acquired.claim, { state: "failed", error: "start_failed" }));
    }
    const running = await claims.update(acquired.claim, { state: "running", agentId });
    return { status: "started", agentId, bundleHash: bundle.bundleHash, claimKey, cost: running.cost };
  }

  return {
    start,
    async readBudget(handle: string): Promise<{ status: "ok"; budget: ResearchBudget } | { status: "unknown-profile" }> {
      if (!await deps.recommendations(handle)) return { status: "unknown-profile" };
      return { status: "ok", budget: await new BudgetStore(root(handle), now).read() };
    },
    async saveBudget(handle: string, value: string | null): Promise<{ status: "ok"; budget: ResearchBudget } | { status: "unknown-profile" }> {
      if (!await deps.recommendations(handle)) return { status: "unknown-profile" };
      return { status: "ok", budget: await new BudgetStore(root(handle), now).save(value) };
    },
  };
}
