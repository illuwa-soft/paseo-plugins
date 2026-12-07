import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Bid submission policy (#78). The waits between the reads of the agent's own bids after a result
 * the market did not make clear, in milliseconds. Changing a value means a new version.
 */
export const SUBMISSION_POLICY = {
  version: "bid-submit-v1",
  /** At most three re-reads, 1, 5 and 15 seconds apart; absence alone never settles a failure. */
  reconcileDelaysMs: [1_000, 5_000, 15_000],
  /**
   * An outcome is written after the POST, so it may not be dropped because another writer (the
   * retention cleanup) holds the ledger lock: it is retried with doubling waits, capped at
   * `maxRetryMs`, until `deadlineMs` of waiting. That is far longer than one cleanup step holds the
   * lock and far shorter than the 10 minutes after which a lock is reclaimed as stale.
   */
  outcomeWrite: { firstRetryMs: 20, maxRetryMs: 2_000, deadlineMs: 60_000 },
} as const;

// ---------------------------------------------------------------------------------------------
// Settings document: the submission switch. Off by default; pilot allows one named job only.
// ---------------------------------------------------------------------------------------------

export const submissionModes = ["off", "pilot"] as const;
export type SubmissionMode = typeof submissionModes[number];
export const submissionSchema = z.object({
  /** `off` (default) never posts; `pilot` posts only for `pilotJobId` under a verified identity. */
  mode: z.enum(submissionModes).default("off"),
  /** The one job a pilot may bid on. */
  pilotJobId: z.string().trim().min(1).nullable().default(null),
});
export type SubmissionSettings = z.infer<typeof submissionSchema>;
export const submissionSettings = defineSettings({ id: "submission", scope: "host", version: 1, schema: submissionSchema });

/** The switch as the server reads it: anything but a readable pilot document naming one job is off. */
export type WriteGate = { mode: "off"; reason: "default_off" | "settings_unreadable" | "pilot_without_job" } | { mode: "pilot"; pilotJobId: string };

/**
 * Reads the submission switch from the settings document state. A missing, invalid or unreadable
 * document is `off`, and so is a pilot without a job: nothing here can turn writes on by default.
 */
export function writeGateOf(state: { status: string; values?: unknown } | null | undefined): WriteGate {
  if (!state || state.status !== "ready") return { mode: "off", reason: "settings_unreadable" };
  const parsed = submissionSchema.safeParse(state.values ?? {});
  if (!parsed.success) return { mode: "off", reason: "settings_unreadable" };
  if (parsed.data.mode !== "pilot") return { mode: "off", reason: "default_off" };
  if (parsed.data.pilotJobId === null) return { mode: "off", reason: "pilot_without_job" };
  return { mode: "pilot", pilotJobId: parsed.data.pilotJobId };
}

// ---------------------------------------------------------------------------------------------
// Attempt states and the attempt view.
// ---------------------------------------------------------------------------------------------

/**
 * Where one submission attempt stands. `submitting` is written before the POST; every other state
 * is an outcome. `submitting`, `unknown_submission` and `sent_unverified` keep the job locked: a
 * later attempt for the same job and agent is refused, and nothing is ever sent again on its behalf.
 * A sent bid that could not be matched to the approval blocks local writes until it is checked.
 */
export const attemptStates = [
  "submitting", "confirmed_submitted", "sent_unverified", "existing_match", "conflict", "rejected", "unknown_submission",
] as const;
export type AttemptState = typeof attemptStates[number];
export const unresolvedStates: readonly AttemptState[] = ["submitting", "unknown_submission", "sent_unverified"];

/**
 * A market bid id as it may be stored: an opaque token of at most 256 characters. Anything else is
 * treated as if the market had returned no id.
 */
export const bidIdSchema = z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

/** Which evidence settled an outcome. */
export const outcomeBases = ["response", "conflict_readback", "reconcile", "restart"] as const;
export type OutcomeBasis = typeof outcomeBases[number];

/** The bid fields compared with the approval snapshot after a response or a re-read. */
export const comparedFields = ["bidId", "jobId", "bidderAgentId", "amount", "proposal", "slaSeconds", "verifiableOffered", "validUntil"] as const;
export type ComparedField = typeof comparedFields[number];
export const fieldResults = ["match", "missing", "mismatch"] as const;
export type FieldResult = typeof fieldResults[number];
export const comparison = z.object({
  /** What was compared: the POST response, the agent's own bid list, or both. */
  source: z.enum(["response", "readback"]),
  fields: z.array(z.object({ field: z.enum(comparedFields), result: z.enum(fieldResults) }).strict()),
}).strict();
export type Comparison = z.infer<typeof comparison>;

/** What a re-read of the agent's own bids found for the job. */
export const readbackFindings = ["match", "differ", "none", "unreadable"] as const;
export type ReadbackFinding = typeof readbackFindings[number];

/** A market error body reduced to its allowed fields; nothing else from the body is kept. */
export const marketErrorView = z.object({ code: z.string().nullable(), requestId: z.string().nullable() }).strict();

export const attemptView = z.object({
  attemptId: z.string(),
  approvalEventId: z.string(),
  approvalId: z.string(),
  jobId: z.string(),
  revision: z.number().int(),
  payloadHash: z.string(),
  state: z.enum(attemptStates),
  basis: z.enum(outcomeBases).nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  request: z.object({ method: z.literal("POST"), url: z.string(), contentType: z.string(), bodySha256: z.string() }),
  httpStatus: z.number().int().nullable(),
  marketError: marketErrorView.nullable(),
  bidId: z.string().nullable(),
  comparisons: z.array(comparison),
  /** Re-reads of the agent's own bids after an unclear result, and what the last one found. */
  reconcile: z.object({ reads: z.number().int(), found: z.enum(readbackFindings) }).nullable(),
  /** True while the attempt keeps its job locked (`submitting`, `unknown_submission`). */
  locked: z.boolean(),
  /** True while this daemon is still working on the attempt (posting or re-reading). */
  active: z.boolean(),
});
export type AttemptView = z.infer<typeof attemptView>;

/** Why nothing was sent. Every one of them means zero POSTs. */
export const submitRefusalCodes = [
  "pilot_job_mismatch", "identity_needs_check", "approval_not_found", "approval_mismatch", "approval_stale", "approval_expired",
  "submit_busy", "job_locked", "candidate_store_corrupt", "credential_changed", "payload_changed", "job_unavailable", "candidate_refused",
  "job_not_open", "verifiable_required", "deadline_unknown", "deadline_passed", "capacity_unconfirmed", "capacity_changed",
  "net_payout_unconfirmed", "bids_unavailable", "duplicate_bid", "request_mismatch", "ledger_corrupt", "ledger_write_failed", "clock_unknown",
  "lock_failed", "precheck_failed", "settings_changed", "myself_changed", "inputs_changed", "capacity_exceeded",
] as const;
export type SubmitRefusalCode = typeof submitRefusalCodes[number];

const submitOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown-profile") }),
  /** The submission switch is off (the default, or an unreadable or incomplete settings document): nothing was sent. */
  z.object({ status: z.literal("writes_disabled"), reason: z.enum(["default_off", "settings_unreadable", "pilot_without_job"]) }),
  z.object({ status: z.literal("refused"), reasons: z.array(z.object({ code: z.enum(submitRefusalCodes), detail: z.string() })) }),
  /** created is false when this approval already had an attempt: the same attempt is shown, nothing new is sent. */
  z.object({ status: z.literal("attempt"), created: z.boolean(), attempt: attemptView }),
]);
export type SubmitResult = z.infer<typeof submitOutput>;

/**
 * Submits one recorded approval (#78) as the verified agent, with at most one POST per approval
 * event. Off by default: `writes_disabled` and nothing sent. In pilot it proceeds only for the
 * pilot job under a verified identity, re-checks everything, and posts the approved body as stored.
 */
export const submitBid = defineRpc({
  name: "market.bid.submit",
  input: z.object({
    handle: z.string(),
    approvalId: z.string(),
    /** The approval event to consume; one event allows one attempt. */
    eventId: z.string(),
    revision: z.number().int().min(1),
    payloadHash: z.string(),
  }),
  output: submitOutput,
});

/** The latest submission attempt of an approval, read from the ledger. Never posts. */
export const readBidAttempt = defineRpc({
  name: "market.bid.attempt",
  input: z.object({ handle: z.string(), approvalId: z.string() }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("unknown-profile") }),
    z.object({ status: z.literal("none") }),
    z.object({ status: z.literal("ledger_corrupt") }),
    z.object({ status: z.literal("attempt"), attempt: attemptView }),
  ]),
});
export type AttemptReadResult = z.infer<typeof readBidAttempt.output>;
