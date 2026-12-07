import type { Safeguard } from "../../shared/research";
import type { Host } from "../agent";
import type { ResearchBundle } from "./bundle";

/** What an executor states it enforces, per safeguard. Only `true` counts; a missing key is not enforced. */
export type CapabilityReport = Partial<Record<Safeguard, boolean>>;

/**
 * Runs one research bundle. `start` is called only after `capabilities()` reported every safeguard
 * as enforced, and at most once per claim attempt. The executor writes research-result-v1 to
 * `returnPath`, and may write research-checkpoint-v1 next to it at the 60-minute mark; both carry
 * `attemptId`, and a file for another attempt is refused. An executor must enforce the limits itself; a prompt that
 * merely asks a full-access agent to stay inside them is not an executor (#67).
 *
 * The limits to enforce are the attempt's, in `context.limits`, never the bundle's `limits`: the bundle is the
 * immutable evidence of the first request and keeps its original cap and 120 minutes on every resume (#75).
 */
export interface ResearchExecutor {
  capabilities(): Promise<CapabilityReport>;
  start(bundle: ResearchBundle, context: AttemptContext): Promise<{ agentId: string }>;
}

/** What one attempt may still use. A resume gets only what earlier attempts left; the limits are never extended. */
export interface AttemptLimits {
  /** USDC this attempt may spend at most, a decimal string; never above the bundle's cap or the claim's reservation. */
  remainingUSDC: string;
  /** Wall-clock minutes this attempt may run at most; never above the bundle's limit less earlier attempts' minutes. */
  remainingMinutes: number;
  /** The absolute hard stop of this attempt (ISO 8601); the executor stops the run by then. */
  deadlineAt: string;
  /** What earlier attempts of the same claim counted: USDC as a decimal string, and wall-clock minutes. */
  used: { costUSDC: string; minutes: number };
}

export interface AttemptContext {
  claimKey: string;
  attemptId: string;
  returnPath: string;
  /** The limits the executor enforces for this attempt, in place of the bundle's original caps. */
  limits: AttemptLimits;
}

/** Builds the executor for a request from the host API, so an executor that creates agents gets one. */
export type ExecutorFactory = (host: Host) => ResearchExecutor;

/**
 * The default executor. No executor in this plugin enforces the safeguards yet, so it reports every
 * one as not enforced and never creates an agent; there is deliberately no full-access fallback.
 */
export const unsupportedExecutor: ExecutorFactory = () => ({
  async capabilities() { return {}; },
  async start() { throw new Error("research_executor_unavailable"); },
});
