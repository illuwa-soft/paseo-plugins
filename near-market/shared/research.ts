import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { compareDecimal, multiplyDecimal } from "./decimal";
import { nonNegativeDecimal } from "./economics";

/**
 * research-handoff-v1 policy values (#67, #69). Changing any value means a new policy version, so
 * a stored bundle always names the numbers it was built with.
 */
export const RESEARCH_POLICY = {
  version: "research-handoff-v1",
  /** Per-job research cost cap in USDC: min(capUSDC, A × capRate, remainingPreAwardBudget). */
  capUSDC: "5",
  capRate: "0.10",
  /** Wall-clock hard stop and the mid-run checkpoint, in minutes; the limit is never extended. */
  wallClockMinutes: 120,
  checkpointMinutes: 60,
} as const;

/** The criteria notes a bundle must carry in full, and the section whose hash is kept apart (#67). */
export const CRITERIA_NOTE_ID = "C54WwuoGVEIV";
export const CRITERIA_SECTION = "## 기준 수정안 (2026-12-06)";
export const REFERENCE_NOTE_ID = "AEPeJDy9VfFa";

/**
 * The protections an executor must enforce, not merely promise in a prompt, before a research agent
 * may be created (#67): an isolated filesystem, a tool allowlist, a network limited to pre-approved
 * public GETs, cost metering with up-front reservation, a wall-clock hard stop and no write credential.
 */
export const SAFEGUARDS = ["isolated_filesystem", "tool_allowlist", "network_blocked", "cost_reservation", "time_hard_stop", "no_write_credentials"] as const;
export type Safeguard = typeof SAFEGUARDS[number];

/** The safeguards a capability report does not state as enforced, in policy order. Anything but `true` is missing. */
export function missingSafeguards(report: Partial<Record<Safeguard, unknown>> | null | undefined): Safeguard[] {
  return SAFEGUARDS.filter((id) => report?.[id] !== true);
}

/** The research cost cap as one exact USDC decimal string; every input is an exact USDC decimal string too. */
export function researchCostCap(input: { amount: string; remainingPreAwardBudget: string }): string {
  const candidates = [RESEARCH_POLICY.capUSDC, multiplyDecimal(input.amount, RESEARCH_POLICY.capRate), input.remainingPreAwardBudget];
  return candidates.reduce((low, value) => compareDecimal(value, low) < 0 ? value : low);
}

export const inputBlockCodes = [
  "criteria_snapshot_missing", "criteria_snapshot_invalid", "criteria_hash_mismatch", "criteria_contains_secret",
  "run_missing", "job_not_in_run", "amount_missing", "budget_missing", "hourly_rate_missing", "budget_exhausted", "bundle_contains_secret",
] as const;
export type InputBlockCode = typeof inputBlockCodes[number];

const cost = z.object({
  /** min(5, A × 0.10, remainingPreAwardBudget) in USDC. */
  capUSDC: z.string(),
  incurredUSDC: z.string(),
  reservedUSDC: z.string(),
  /** cap − incurred − reserved. */
  remainingUSDC: z.string(),
});
export type ResearchCost = z.infer<typeof cost>;

/** The states a stored claim attempt can hold; `interrupted` is written only when a resume supersedes the attempt. */
export const claimStates = ["starting", "running", "interrupted", "failed"] as const;
export type ClaimState = typeof claimStates[number];

/**
 * The research states shown to a person (#75). `checkpoint` is a running attempt that reported its
 * midpoint; `interrupted` is an attempt that cannot still be running (its start was cut off, or it
 * passed the hard stop without a result); `result` holds a registered research-result-v1. Nothing
 * leaves `interrupted` or `failed` except an explicit resume.
 */
export const researchStates = ["starting", "running", "checkpoint", "interrupted", "failed", "result"] as const;
export type ResearchState = typeof researchStates[number];

const startResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown-profile") }),
  z.object({ status: z.literal("blocked_input"), reasons: z.array(z.object({ code: z.enum(inputBlockCodes), detail: z.string() })) }),
  z.object({ status: z.literal("blocked_capability"), missing: z.array(z.enum(SAFEGUARDS)), bundleHash: z.string(), claimKey: z.string(), cost }),
  z.object({ status: z.literal("started"), agentId: z.string(), bundleHash: z.string(), claimKey: z.string(), cost }),
  // A claim for the same key already exists; the request starts nothing and adds no cost.
  z.object({ status: z.literal("existing"), state: z.enum(researchStates), agentId: z.string().nullable(), bundleHash: z.string(), claimKey: z.string(), cost }),
]);
export type ResearchStartResult = z.infer<typeof startResult>;

/** Where the research must stay: a pinned repository and paths, or nulls with a reason when none applies. */
export const researchScope = z.object({
  repositoryUrl: z.string().url().startsWith("https://").nullable().default(null),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/).nullable().default(null),
  ref: z.string().trim().min(1).nullable().default(null),
  allowedPaths: z.array(z.string().trim().min(1)).default([]),
  excludedPaths: z.array(z.string().trim().min(1)).default([]),
  outputFormat: z.string().trim().min(1).nullable().default(null),
}).refine((scope) => scope.repositoryUrl === null || scope.commitSha !== null, { message: "저장소를 지정하면 고정 commit SHA가 필요합니다", path: ["commitSha"] });
export type ResearchScope = z.infer<typeof researchScope>;

/**
 * Builds one job's research-handoff-v1 bundle and starts a research agent only when the executor
 * enforces every safeguard. Reads plugin-data and settings only; it never calls the market.
 */
export const startResearch = defineRpc({
  name: "market.research.start",
  input: z.object({ handle: z.string(), jobId: z.string().min(1), scope: researchScope.optional() }),
  output: startResult,
});

const budget = z.object({ remainingPreAwardBudget: z.string().nullable(), updatedAt: z.string().nullable() });
export type ResearchBudget = z.infer<typeof budget>;
const budgetOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), budget }),
  z.object({ status: z.literal("unknown-profile") }),
]);
/** The remaining pre-award research budget of a profile, kept in plugin-data. */
export const readResearchBudget = defineRpc({ name: "market.research.budget.read", input: z.object({ handle: z.string() }), output: budgetOutput });
export const saveResearchBudget = defineRpc({
  name: "market.research.budget.save",
  input: z.object({ handle: z.string(), remainingPreAwardBudget: nonNegativeDecimal.nullable() }),
  output: budgetOutput,
});
