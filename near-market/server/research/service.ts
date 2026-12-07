import { join } from "node:path";
import { compareDecimal, subtractDecimal } from "../../shared/decimal";
import type { ProfileRecommendations } from "../../shared/recommendation";
import {
  missingSafeguards, RESEARCH_POLICY, researchCostCap, researchScope, type InputBlockCode, type ResearchBudget, type ResearchCost, type ResearchScope, type ResearchStartResult,
} from "../../shared/research";
import type { Host } from "../agent";
import { canonical } from "../recommend/canonical";
import type { Workload } from "../recommend/engine";
import { economicsSnapshotOf, type RecommendationDeps } from "../recommend/service";
import { RunStore } from "../recommend/store";
import { buildBundle, dedupeOf, findJob, type StoredBundle } from "./bundle";
import { unsupportedExecutor, type ExecutorFactory } from "./executor";
import { containsSecret, CRITERIA_SNAPSHOT_FILE, readCriteriaSnapshot } from "./snapshot";
import { attemptIdOf, BudgetStore, BundleStore, ClaimStore, researchRelative, researchRoot, ResultStore, type Claim } from "./store";
import { CHECKPOINT_FILE, RESULT_FILE, RESULT_POLICY, type ResearchResult, type ResearchResumeResult, type ResearchStatusEntry, type ResearchStatusOutput } from "../../shared/research-status";
import { verifyCheckpoint, verifyResult } from "./result";
import { attemptLimits, minutesUsed, statusOf, supersede } from "./state";

export { RESULT_FILE };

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

function existing(entry: ResearchStatusEntry): ResearchStartResult {
  const { capUSDC, incurredUSDC, reservedUSDC, remainingUSDC } = entry.cost;
  return { status: "existing", state: entry.state, agentId: entry.agentId, bundleHash: entry.bundleHash, claimKey: entry.claimKey, cost: { capUSDC, incurredUSDC, reservedUSDC, remainingUSDC } };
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
  // Claims this process is inside the executor's start for. A stored `starting` claim missing here was cut
  // off by a crash or restart: it reads as interrupted and is never started again without a resume.
  const inFlight = new Map<string, number>();
  const flightKey = (handle: string, claimKey: string) => `${root(handle)}\u0000${claimKey}`;
  async function flying<T>(handle: string, claimKey: string, run: () => Promise<T>): Promise<T> {
    const key = flightKey(handle, claimKey);
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    try { return await run(); }
    finally {
      const left = (inFlight.get(key) ?? 1) - 1;
      if (left > 0) inFlight.set(key, left); else inFlight.delete(key);
    }
  }

  /**
   * Re-reads what the current attempt returned and builds its status. A result that passes every
   * check is registered once; a refused file leaves its reason. Nothing here starts an executor or
   * calls the market, so a poll or a restart can never restart research.
   */
  async function observe(handle: string, claim: Claim): Promise<ResearchStatusEntry> {
    const directory = root(handle);
    const results = new ResultStore(directory, now);
    const expected = { requestId: claim.claimKey, attemptId: claim.attemptId, inputHash: claim.bundleHash,
      previous: claim.previous.map((attempt) => ({ attemptId: attempt.attemptId, number: attempt.number })) };
    const returned = join(directory, "results", claim.claimKey);
    let registered = await results.registered(claim.claimKey, claim.attemptId);
    let checkpoint = null;
    let rejection = null;
    if (!registered) {
      const verified = await verifyResult(join(returned, RESULT_FILE), expected);
      if (verified.ok) registered = await results.register(claim.claimKey, claim.attemptId, verified.value);
      else if (verified.code !== "absent") rejection = await results.reject(claim.claimKey, claim.attemptId, { code: verified.code, detail: verified.detail, file: RESULT_FILE });
    }
    if (!registered) {
      const verified = await verifyCheckpoint(join(returned, CHECKPOINT_FILE), expected);
      if (verified.ok) checkpoint = verified.value;
      else if (verified.code !== "absent") rejection ??= await results.reject(claim.claimKey, claim.attemptId, { code: verified.code, detail: verified.detail, file: CHECKPOINT_FILE });
    }
    return statusOf({ claim, registered, checkpoint, rejection, inFlight: inFlight.has(flightKey(handle, claim.claimKey)), now: now() });
  }

  /** Runs the executor's start for the claim's current attempt; a failure is recorded and never retried. */
  async function launch(handle: string, claim: Claim, bundle: Parameters<ReturnType<ExecutorFactory>["start"]>[0], executor: ReturnType<ExecutorFactory>): Promise<Claim> {
    const claims = new ClaimStore(root(handle), now);
    // The executor gets this attempt's limits beside the unchanged bundle; nothing left means no start at all.
    const limits = attemptLimits(claim, bundle.limits);
    if (!limits) return claims.update(claim, { state: "failed", error: "start_failed" });
    let agentId: string;
    try {
      ({ agentId } = await executor.start(bundle, { claimKey: claim.claimKey, attemptId: claim.attemptId, returnPath: join(root(handle), "results", claim.claimKey, RESULT_FILE), limits }));
    } catch {
      // A failed start is not restarted automatically; the claim keeps the key until an explicit resume.
      return claims.update(claim, { state: "failed", error: "start_failed" });
    }
    return claims.update(claim, { state: "running", agentId });
  }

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
      if (held) return existing(await observe(input.handle, held));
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

    // The whole cap is reserved before the executor starts, so the run can never spend past it. The flight
    // is marked before the claim exists, so no status read sees this start as cut off.
    return flying(input.handle, claimKey, async () => {
      const acquired = await claims.acquire(claimKey, { jobId: bundle.dedupe.jobId, snapshotHash: bundle.dedupe.snapshotHash,
        criteriaHash: bundle.dedupe.criteriaHash, scopeHash: bundle.dedupe.scopeHash }, bundle.bundleHash, costOf(capUSDC, ZERO, capUSDC));
      if (!acquired.won) return existing(await observe(input.handle, acquired.claim));
      const launched = await launch(input.handle, acquired.claim, bundle, executor);
      if (launched.state !== "running" || launched.agentId === null) return existing(await observe(input.handle, launched));
      return { status: "started", agentId: launched.agentId, bundleHash: bundle.bundleHash, claimKey, cost: launched.cost };
    });
  }

  async function status(input: { handle: string; jobId?: string | undefined }): Promise<ResearchStatusOutput> {
    if (!await deps.recommendations(input.handle)) return { status: "unknown-profile" };
    const claims = (await new ClaimStore(root(input.handle), now).list())
      .filter((claim) => input.jobId === undefined || claim.key.jobId === input.jobId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.claimKey.localeCompare(b.claimKey));
    const entries: ResearchStatusEntry[] = [];
    for (const claim of claims) entries.push(await observe(input.handle, claim));
    return {
      status: "ok",
      policy: { wallClockMinutes: RESEARCH_POLICY.wallClockMinutes, checkpointMinutes: RESEARCH_POLICY.checkpointMinutes, extendable: false, maxResultBytes: RESULT_POLICY.maxBytes },
      entries,
    };
  }

  /**
   * The explicit resume of an interrupted or failed attempt (#75). It first re-reads what the attempt
   * left: a valid result is registered instead. Otherwise the attempt is kept with the cost and time
   * it counts, and a new attempt with a new attemptId starts with only what the limits have left.
   */
  async function resume(input: { handle: string; claimKey: string }, host: Host): Promise<ResearchResumeResult> {
    if (!await deps.recommendations(input.handle)) return { status: "unknown-profile" };
    const directory = root(input.handle);
    const claims = new ClaimStore(directory, now);
    const claim = await claims.read(input.claimKey);
    if (!claim) return { status: "not_found" };
    const before = await new ResultStore(directory, now).registered(claim.claimKey, claim.attemptId);
    const entry = await observe(input.handle, claim);
    if (entry.state === "result" && !before) return { status: "registered", entry };
    if (entry.state !== "interrupted" && entry.state !== "failed") return { status: "not_resumable", entry };

    const past = supersede(entry, claim, now());
    if (minutesUsed([...claim.previous, past]) >= RESEARCH_POLICY.wallClockMinutes) return { status: "limit_reached", limit: "time", entry };
    // The cap is worked out again from today's A and budget; a resume never gets more than the first attempt's cap.
    const capUSDC = await resumeCap(input.handle, claim);
    const remaining = subtractDecimal(capUSDC, entry.cost.incurredUSDC);
    if (compareDecimal(remaining, ZERO) <= 0) return { status: "limit_reached", limit: "cost", entry };

    const executor = executorOf(host);
    const missing = missingSafeguards(await executor.capabilities().catch(() => null));
    if (missing.length > 0) return { status: "blocked_capability", missing, entry };
    const bundle = await new BundleStore(directory).read(claim.bundleHash);

    const number = claim.attemptNumber + 1;
    const key = flightKey(input.handle, claim.claimKey);
    return flying(input.handle, claim.claimKey, async () => {
      if (!await claims.takeAttempt(claim.claimKey, number)) {
        const current = await claims.read(claim.claimKey);
        // A marker whose attempt never reached the claim, with no other resume running here, was left by a
        // resume cut off between the two writes. It is released and taken once more; anything else is a resume
        // that is already under way or done.
        const orphaned = current !== null && current.attemptNumber === claim.attemptNumber && (inFlight.get(key) ?? 0) <= 1;
        if (orphaned) await claims.releaseAttempt(claim.claimKey, number);
        if (!orphaned || !await claims.takeAttempt(claim.claimKey, number)) {
          return { status: "existing", entry: await observe(input.handle, current ?? claim) };
        }
      }
      const next = await claims.update(claim, {
        previous: [...claim.previous, past], attemptNumber: number, attemptId: attemptIdOf(claim.claimKey, number), attemptStartedAt: now().toISOString(),
        state: "starting", agentId: null, error: null, cost: costOf(capUSDC, entry.cost.incurredUSDC, remaining),
      });
      const launched = await launch(input.handle, next, bundle, executor);
      return { status: "resumed", entry: await observe(input.handle, launched) };
    });
  }

  /**
   * The cap a resume may use: the smaller of the first attempt's cap and min(5, A×0.10, remaining
   * pre-award budget) from today's inputs. A missing A or budget leaves nothing to spend.
   */
  async function resumeCap(handle: string, claim: Claim): Promise<string> {
    const profile = await deps.recommendations(handle);
    const amount = profile?.inputs?.jobs[claim.key.jobId]?.amount ?? null;
    const budget = (await new BudgetStore(root(handle), now).read()).remainingPreAwardBudget;
    if (amount === null || budget === null) return ZERO;
    const today = researchCostCap({ amount, remainingPreAwardBudget: budget });
    return compareDecimal(today, claim.cost.capUSDC) < 0 ? today : claim.cost.capUSDC;
  }

  /**
   * The registered result of a claim's current attempt and the bundle it ran on (#76). It observes
   * first, so a result returned since the last poll is checked and registered; only a registered
   * server copy is ever handed out, never what the executor's return location holds now.
   */
  async function registered(handle: string, claimKey: string): Promise<{ claimKey: string; attemptId: string; result: ResearchResult; bundle: StoredBundle } | null> {
    if (!await deps.recommendations(handle)) return null;
    const directory = root(handle);
    const claim = await new ClaimStore(directory, now).read(claimKey);
    if (!claim) return null;
    await observe(handle, claim);
    const stored = await new ResultStore(directory, now).registered(claim.claimKey, claim.attemptId);
    if (!stored) return null;
    const bundle = await new BundleStore(directory).read(claim.bundleHash);
    return { claimKey: claim.claimKey, attemptId: claim.attemptId, result: stored.result, bundle };
  }

  return {
    start,
    status,
    resume,
    registered,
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
