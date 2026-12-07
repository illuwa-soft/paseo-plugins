import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { isDecimal } from "./decimal";
import { nonNegativeDecimal } from "./economics";
import { RESEARCH_POLICY, researchStates, SAFEGUARDS } from "./research";

export { researchStates, type ResearchState } from "./research";

/**
 * research-result-v1 receipt policy (#67, #75). The size limit is a policy value like the cost cap:
 * changing it means a new version. The wall-clock limit and the checkpoint come from RESEARCH_POLICY
 * and are never extended by anything an executor writes.
 */
export const RESULT_POLICY = {
  version: "research-result-v1",
  /** The largest result or checkpoint file the server reads, in bytes; a larger file is refused unread. */
  maxBytes: 262_144,
} as const;

/** File names inside a claim's return directory, next to the bundle's returnLocation. */
export const RESULT_FILE = "research-result-v1.json";
export const CHECKPOINT_FILE = "research-checkpoint-v1.json";
export const CHECKPOINT_SCHEMA = "research-checkpoint-v1";

/** A signed exact decimal string, for net values that may be negative. */
const decimal = z.string().refine(isDecimal, "십진 문자열이 아닙니다");

export const resultStatuses = ["ready_draft", "partial", "hold", "exclude", "blocked"] as const;
export type ResultStatus = typeof resultStatuses[number];

export const checkpointChoices = ["continue", "narrow", "stop", "hold"] as const;
export type CheckpointChoice = typeof checkpointChoices[number];

/**
 * The 60-minute midpoint judgment and its basis (#67). It has no field that could extend the time
 * or cost limit; a narrow keeps the required conditions, a stop or hold ends the run.
 */
export const checkpointRecord = z.object({
  elapsedMinutes: z.number().int().min(0).max(RESEARCH_POLICY.wallClockMinutes),
  at: z.string().datetime({ offset: true }),
  choice: z.enum(checkpointChoices),
  reason: z.string().min(1),
  basis: z.object({
    provenCandidates: z.number().int().min(0),
    requiredFindings: z.number().int().min(0).nullable(),
    differences: z.array(z.string()),
    rejected: z.array(z.string()),
    remainingUSDC: nonNegativeDecimal,
    remainingMinutes: z.number().int().min(0).max(RESEARCH_POLICY.wallClockMinutes),
    formatFeasible: z.boolean().nullable(),
  }).strict(),
  routerRecord: z.object({
    source: z.enum(["router", "direct", "manual"]),
    confidence: z.number().min(0).max(1).nullable(),
    reason: z.string(),
  }).strict().nullable(),
}).strict();
export type CheckpointRecord = z.infer<typeof checkpointRecord>;

/** Cost as the executor metered it, in USDC; the server never takes it as lower than what it reserved for an unknown. */
export const reportedCost = z.object({
  incurred: nonNegativeDecimal,
  reserved: nonNegativeDecimal,
  remaining: nonNegativeDecimal,
  low: nonNegativeDecimal.nullable(),
  base: nonNegativeDecimal.nullable(),
  high: nonNegativeDecimal.nullable(),
  units: z.literal("USDC"),
  rateVersion: z.string().nullable(),
}).strict();
export type ReportedCost = z.infer<typeof reportedCost>;

const evidence = z.object({
  claim: z.string().min(1),
  source: z.string().nullable(),
  commit: z.string().nullable(),
  path: z.string().nullable(),
  lineRange: z.string().nullable(),
  quote: z.string().nullable(),
  command: z.string().nullable(),
  exit: z.number().int().nullable(),
  expectedIndependent: z.unknown(),
  actual: z.unknown(),
  control: z.string().nullable(),
  mutation: z.string().nullable(),
  result: z.enum(["verified", "unverified", "refuted"]),
  artifactHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
}).strict();
export type ResultEvidence = z.infer<typeof evidence>;

/**
 * research-result-v1 (#67). Strict: an unknown key is a schema violation, so a result can never
 * carry an approval or submission state, and `ready_draft` is only a draft. `inputHash` is the
 * bundleHash the research ran on; `resultHash` is the SHA-256 of the canonical JSON of every other
 * key, as for bundles.
 */
export const researchResult = z.object({
  schema: z.literal(RESULT_POLICY.version),
  requestId: z.string().min(1),
  attemptId: z.string().min(1),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  scope: z.string().nullable(),
  status: z.enum(resultStatuses),
  proposalDraft: z.object({
    text: z.string(),
    checks: z.array(z.object({ rule: z.string().min(1), ok: z.boolean(), detail: z.string().nullable() }).strict()),
  }).strict().nullable(),
  evidence: z.array(evidence),
  checkedAndFine: z.array(z.string()),
  rejectedHypotheses: z.array(z.string()),
  cost: reportedCost,
  netLow: decimal.nullable(),
  netBase: decimal.nullable(),
  netHigh: decimal.nullable(),
  checkpoint: checkpointRecord.nullable(),
  unknowns: z.array(z.string()),
  nextEvidence: z.array(z.string()),
  resultHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type ResearchResult = z.infer<typeof researchResult>;

/** The checkpoint an executor writes at the 60-minute mark while it keeps running. */
export const researchCheckpoint = z.object({
  schema: z.literal(CHECKPOINT_SCHEMA),
  requestId: z.string().min(1),
  attemptId: z.string().min(1),
  inputHash: z.string().regex(/^[0-9a-f]{64}$/),
  checkpoint: checkpointRecord,
  cost: reportedCost,
  resultHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type ResearchCheckpoint = z.infer<typeof researchCheckpoint>;

/** Why a returned file was not registered. */
export const rejectionCodes = ["unreadable", "not_regular_file", "too_large", "invalid_json", "schema_violation", "request_mismatch",
  "attempt_mismatch", "stale_previous_attempt", "input_hash_mismatch", "hash_mismatch"] as const;
export type RejectionCode = typeof rejectionCodes[number];

export const stateReasons = ["start_failed", "start_unconfirmed", "time_limit_reached"] as const;
export type StateReason = typeof stateReasons[number];

const attempt = z.object({
  attemptId: z.string(),
  number: z.number().int().min(1),
  state: z.enum(researchStates),
  agentId: z.string().nullable(),
  startedAt: z.string(),
  reservedUSDC: z.string(),
  /** Cumulative-cost share of this attempt: the metered cost, or the reservation while it is unknown. */
  incurredUSDC: z.string(),
  estimated: z.boolean(),
  /** Wall-clock minutes this attempt counts against the limit, once it has ended. */
  minutesUsed: z.number().int().nullable(),
});
export type AttemptView = z.infer<typeof attempt>;

const statusEntry = z.object({
  claimKey: z.string(),
  jobId: z.string(),
  bundleHash: z.string(),
  state: z.enum(researchStates),
  reason: z.enum(stateReasons).nullable(),
  attemptId: z.string(),
  attemptNumber: z.number().int(),
  agentId: z.string().nullable(),
  startedAt: z.string(),
  /** When the 60-minute judgment falls due for this attempt; null when earlier attempts already used that time. */
  checkpointDueAt: z.string().nullable(),
  /** The hard stop of this attempt: the 120 minutes less what earlier attempts used, never more. */
  deadlineAt: z.string(),
  checkpoint: checkpointRecord.nullable(),
  /** Across every attempt: cap, cumulative incurred, the open reservation and what is left. */
  cost: z.object({ capUSDC: z.string(), incurredUSDC: z.string(), reservedUSDC: z.string(), remainingUSDC: z.string(), estimated: z.boolean() }),
  attempts: z.array(attempt),
  result: z.object({
    status: z.enum(resultStatuses),
    resultHash: z.string(),
    registeredAt: z.string(),
    commit: z.string().nullable(),
    evidence: z.array(evidence),
    checkedAndFine: z.array(z.string()),
    rejectedHypotheses: z.array(z.string()),
    unknowns: z.array(z.string()),
    nextEvidence: z.array(z.string()),
    proposalDraft: researchResult.shape.proposalDraft,
    netLow: z.string().nullable(), netBase: z.string().nullable(), netHigh: z.string().nullable(),
  }).nullable(),
  rejection: z.object({ code: z.enum(rejectionCodes), detail: z.string(), at: z.string(), file: z.enum([RESULT_FILE, CHECKPOINT_FILE]) }).nullable(),
  canResume: z.boolean(),
});
export type ResearchStatusEntry = z.infer<typeof statusEntry>;

const statusOutput = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    policy: z.object({ wallClockMinutes: z.number(), checkpointMinutes: z.number(), extendable: z.literal(false), maxResultBytes: z.number() }),
    entries: z.array(statusEntry),
  }),
  z.object({ status: z.literal("unknown-profile") }),
]);
export type ResearchStatusOutput = z.infer<typeof statusOutput>;

/**
 * The research state of a profile's claims, optionally of one job. Reading it re-reads and registers
 * returned results, never starts, resumes or calls an executor, and makes no market call.
 */
export const readResearchStatus = defineRpc({
  name: "market.research.status.read",
  input: z.object({ handle: z.string(), jobId: z.string().min(1).optional() }),
  output: statusOutput,
});

const resumeOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown-profile") }),
  z.object({ status: z.literal("not_found") }),
  // Only an interrupted or failed attempt resumes; anything else is left as it is.
  z.object({ status: z.literal("not_resumable"), entry: statusEntry }),
  // A valid result of the previous attempt was waiting in the return location: registered instead of resuming.
  z.object({ status: z.literal("registered"), entry: statusEntry }),
  z.object({ status: z.literal("blocked_capability"), missing: z.array(z.enum(SAFEGUARDS)), entry: statusEntry }),
  // The cumulative cost or wall-clock limit leaves nothing for another attempt; limits are never extended.
  z.object({ status: z.literal("limit_reached"), limit: z.enum(["cost", "time"]), entry: statusEntry }),
  z.object({ status: z.literal("resumed"), entry: statusEntry }),
  // Another resume of the same attempt won the race; this one started nothing.
  z.object({ status: z.literal("existing"), entry: statusEntry }),
]);
export type ResearchResumeResult = z.infer<typeof resumeOutput>;

/** Explicitly resumes an interrupted or failed research with a new attemptId; the cost so far carries over. */
export const resumeResearch = defineRpc({
  name: "market.research.resume",
  input: z.object({ handle: z.string(), claimKey: z.string().regex(/^[0-9a-f]{64}$/) }),
  output: resumeOutput,
});
