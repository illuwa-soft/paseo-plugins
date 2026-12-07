import { addDecimal, compareDecimal, subtractDecimal, sumDecimal } from "../../shared/decimal";
import { RESEARCH_POLICY } from "../../shared/research";
import type { AttemptView, ResearchCheckpoint, ResearchState, ResearchStatusEntry, StateReason } from "../../shared/research-status";
import type { AttemptLimits } from "./executor";
import type { Claim, PastAttempt, Registered, Rejection } from "./store";

/** What the server read for a claim's current attempt; everything the state follows from. */
export interface Observed {
  claim: Claim;
  /** The verified result registered for the current attempt. */
  registered: Registered | null;
  /** The verified checkpoint the current attempt left, if any. */
  checkpoint: ResearchCheckpoint | null;
  /** The last refusal of a returned file of the current attempt. */
  rejection: Rejection | null;
  /** True while this daemon process is inside the executor's start for the claim. */
  inFlight: boolean;
  now: Date;
}

const MINUTE = 60_000;
const ZERO = "0";
const later = (at: string, minutes: number) => new Date(Date.parse(at) + minutes * MINUTE).toISOString();
const max = (a: string, b: string) => compareDecimal(a, b) >= 0 ? a : b;

/** Wall-clock minutes the earlier attempts used; together with the current attempt they never pass the limit. */
export function minutesUsed(previous: readonly PastAttempt[]): number {
  return previous.reduce((total, attempt) => total + attempt.minutesUsed, 0);
}

/**
 * The checkpoint and the hard stop of the current attempt. The 120 minutes are one budget across
 * attempts: a resume gets only what earlier attempts left, so the limit is never extended.
 */
export function attemptWindow(claim: Pick<Claim, "attemptStartedAt" | "previous">): { checkpointDueAt: string | null; deadlineAt: string } {
  const used = minutesUsed(claim.previous);
  const left = Math.max(0, RESEARCH_POLICY.wallClockMinutes - used);
  const toCheckpoint = RESEARCH_POLICY.checkpointMinutes - used;
  return { checkpointDueAt: toCheckpoint > 0 ? later(claim.attemptStartedAt, toCheckpoint) : null, deadlineAt: later(claim.attemptStartedAt, left) };
}

/**
 * The limits the executor enforces for the claim's current attempt: the claim's reservation and what the
 * minutes have left, both bounded by the bundle's original caps less what earlier attempts counted. A start
 * with nothing left in either is refused; a pure function of the claim and the bundle's limits.
 */
export function attemptLimits(claim: Pick<Claim, "attemptStartedAt" | "previous" | "cost">, caps: { costCapUSDC: string; wallClockMinutes: number }): AttemptLimits | null {
  const used = { costUSDC: sumDecimal(claim.previous.map((attempt) => attempt.incurredUSDC)), minutes: minutesUsed(claim.previous) };
  const capLeft = subtractDecimal(caps.costCapUSDC, used.costUSDC);
  const remainingUSDC = compareDecimal(claim.cost.reservedUSDC, capLeft) <= 0 ? claim.cost.reservedUSDC : capLeft;
  const remainingMinutes = Math.min(caps.wallClockMinutes, RESEARCH_POLICY.wallClockMinutes) - used.minutes;
  if (compareDecimal(remainingUSDC, ZERO) <= 0 || remainingMinutes <= 0) return null;
  return { remainingUSDC, remainingMinutes, deadlineAt: later(claim.attemptStartedAt, remainingMinutes), used };
}

/** The state of the current attempt, and why when it ended without a result. */
export function stateOf(observed: Pick<Observed, "claim" | "registered" | "checkpoint" | "inFlight" | "now">): { state: ResearchState; reason: StateReason | null } {
  const { claim } = observed;
  if (observed.registered) return { state: "result", reason: null };
  switch (claim.state) {
    case "failed": return { state: "failed", reason: "start_failed" };
    case "interrupted": return { state: "interrupted", reason: "start_unconfirmed" };
    // A start this process is not running was cut off (a crash or restart mid-start); it is never redone by itself.
    case "starting": return observed.inFlight ? { state: "starting", reason: null } : { state: "interrupted", reason: "start_unconfirmed" };
    case "running": {
      if (observed.now.getTime() >= Date.parse(attemptWindow(claim).deadlineAt)) return { state: "interrupted", reason: "time_limit_reached" };
      return { state: observed.checkpoint ? "checkpoint" : "running", reason: null };
    }
  }
}

/**
 * The current attempt's share of the cost. A result or a running checkpoint states what was metered.
 * An attempt that ended without a result counts its whole reservation, since what it spent is not
 * known: a start cut off before it was confirmed may already have created an agent. Only a start the
 * executor refused outright (start_failed) ran no metered work and counts nothing.
 */
export function attemptCost(observed: Pick<Observed, "claim" | "registered" | "checkpoint">, state: ResearchState, reason: StateReason | null): { incurredUSDC: string; openUSDC: string; estimated: boolean } {
  const reserved = observed.claim.cost.reservedUSDC;
  if (observed.registered) return { incurredUSDC: observed.registered.result.cost.incurred, openUSDC: ZERO, estimated: false };
  if (state === "interrupted" || state === "failed") {
    return reason === "start_failed" ? { incurredUSDC: ZERO, openUSDC: ZERO, estimated: false } : { incurredUSDC: reserved, openUSDC: ZERO, estimated: true };
  }
  const metered = observed.checkpoint?.cost.incurred ?? ZERO;
  return { incurredUSDC: metered, openUSDC: max(subtractDecimal(reserved, metered), ZERO), estimated: false };
}

/**
 * When an ended attempt stops counting against the wall-clock limit: a failed start when it was
 * recorded, an interrupted attempt now, both never past the attempt's hard stop.
 */
function endedAt(state: ResearchState, claim: Claim, now: Date): string {
  const end = state === "failed" ? Date.parse(claim.updatedAt) : now.getTime();
  return new Date(Math.min(end, Date.parse(attemptWindow(claim).deadlineAt))).toISOString();
}

/** The wall-clock minutes an ended attempt counts, rounded up and never more than the limit has left. */
function endedMinutes(state: ResearchState, claim: Claim, now: Date): number {
  const left = RESEARCH_POLICY.wallClockMinutes - minutesUsed(claim.previous);
  return Math.min(left, Math.max(0, Math.ceil((Date.parse(endedAt(state, claim, now)) - Date.parse(claim.attemptStartedAt)) / MINUTE)));
}

/** Builds the status entry of one claim from what was read; a pure function of its input. */
export function statusOf(observed: Observed): ResearchStatusEntry {
  const { claim, registered } = observed;
  const { state, reason } = stateOf(observed);
  const current = attemptCost(observed, state, reason);
  const window = attemptWindow(claim);
  const previousIncurred = sumDecimal(claim.previous.map((attempt) => attempt.incurredUSDC));
  const incurredUSDC = addDecimal(previousIncurred, current.incurredUSDC);
  const capUSDC = claim.cost.capUSDC;
  const attempts: AttemptView[] = [
    ...claim.previous.map((attempt) => ({ attemptId: attempt.attemptId, number: attempt.number, state: attempt.state, agentId: attempt.agentId, startedAt: attempt.startedAt,
      reservedUSDC: attempt.reservedUSDC, incurredUSDC: attempt.incurredUSDC, estimated: attempt.estimated, minutesUsed: attempt.minutesUsed })),
    { attemptId: claim.attemptId, number: claim.attemptNumber, state, agentId: claim.agentId, startedAt: claim.attemptStartedAt,
      reservedUSDC: claim.cost.reservedUSDC, incurredUSDC: current.incurredUSDC, estimated: current.estimated, minutesUsed: null },
  ];
  const result = registered?.result;
  return {
    claimKey: claim.claimKey,
    jobId: claim.key.jobId,
    bundleHash: claim.bundleHash,
    state,
    reason,
    attemptId: claim.attemptId,
    attemptNumber: claim.attemptNumber,
    agentId: claim.agentId,
    startedAt: claim.attemptStartedAt,
    checkpointDueAt: window.checkpointDueAt,
    deadlineAt: window.deadlineAt,
    checkpoint: result?.checkpoint ?? observed.checkpoint?.checkpoint ?? null,
    cost: {
      capUSDC, incurredUSDC, reservedUSDC: current.openUSDC,
      remainingUSDC: subtractDecimal(subtractDecimal(capUSDC, incurredUSDC), current.openUSDC),
      estimated: current.estimated || claim.previous.some((attempt) => attempt.estimated),
    },
    attempts,
    result: result && registered ? {
      status: result.status, resultHash: result.resultHash, registeredAt: registered.registeredAt, commit: result.commit,
      evidence: result.evidence, checkedAndFine: result.checkedAndFine, rejectedHypotheses: result.rejectedHypotheses,
      unknowns: result.unknowns, nextEvidence: result.nextEvidence, proposalDraft: result.proposalDraft,
      netLow: result.netLow, netBase: result.netBase, netHigh: result.netHigh,
    } : null,
    rejection: registered ? null : observed.rejection,
    // Only an ended attempt resumes, and only while both limits leave something for the next one.
    canResume: (state === "interrupted" || state === "failed")
      && compareDecimal(subtractDecimal(capUSDC, incurredUSDC), ZERO) > 0
      && minutesUsed(claim.previous) + endedMinutes(state, claim, observed.now) < RESEARCH_POLICY.wallClockMinutes,
  };
}

/**
 * The record a resume keeps of the attempt it supersedes. Its wall-clock time runs from its start to
 * the earlier of the resume and its hard stop, so time it may have used is never handed out again.
 */
export function supersede(entry: ResearchStatusEntry, claim: Claim, now: Date): PastAttempt {
  if (entry.state !== "interrupted" && entry.state !== "failed") throw new Error(`not_resumable:${entry.state}`);
  const current = entry.attempts[entry.attempts.length - 1]!;
  return {
    attemptId: claim.attemptId, number: claim.attemptNumber, state: entry.state, reason: entry.reason, agentId: claim.agentId,
    startedAt: claim.attemptStartedAt, endedAt: endedAt(entry.state, claim, now), reservedUSDC: claim.cost.reservedUSDC,
    incurredUSDC: current.incurredUSDC, estimated: current.estimated, minutesUsed: endedMinutes(entry.state, claim, now),
  };
}
