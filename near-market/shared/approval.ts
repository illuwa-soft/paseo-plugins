import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * approved-bid-v1 policy values (#68, #69). Changing any value means a new policy version, so a
 * stored candidate always names the numbers it was checked against.
 */
export const APPROVAL_POLICY = {
  version: "approved-bid-v1",
  /** The canonical JSON rules the payload hash is computed with. */
  canonical: "near-market.canonical-json.v1",
  /**
   * The product's own SLA range for a standard bid, in seconds (1 to 30 days). The platform's
   * lower bound is ambiguous, so anything under one day is refused until it is confirmed (#68).
   */
  standardSla: { min: 86_400, max: 2_592_000 },
  /** A quote's SLA range, in seconds (10 minutes to 30 days). */
  quoteSla: { min: 600, max: 2_592_000 },
  /** A quote's validUntil may lie at most this far ahead of preparation. */
  quoteValidMaxMs: 14 * 24 * 60 * 60_000,
  /** The only budget token a bid is ever prepared in. */
  currency: "USDC",
  /** The market fee, as the complement of the recommendation fee multiplier (0.95). */
  feeRate: "0.05",
} as const;

/** A quote job, told apart the way the recommendation engine does, or by its kind. */
export function isQuoteJob(job: Record<string, unknown>): boolean {
  const text = (key: string) => typeof job[key] === "string" && (job[key] as string).trim() !== "";
  return job.jobKind === "quote" || text("invitedAgentId") || text("quoteState") || text("pricingPlanId");
}

/**
 * Why no approval candidate was made. The first six are the refusals #69 names; the rest are the
 * preconditions a candidate cannot be built without.
 */
export const refusalCodes = [
  "not_usdc", "identity_needs_check", "principal_not_self", "sla_out_of_range", "amount_invalid", "quote_fields_on_non_quote",
  "research_not_found", "research_not_ready", "job_unavailable", "job_mismatch", "amount_not_inputs",
  "quote_valid_until_missing", "quote_valid_until_invalid", "research_mismatch", "candidate_store_corrupt",
] as const;
export type RefusalCode = typeof refusalCodes[number];
const refusal = z.object({ code: z.enum(refusalCodes), detail: z.string() });
export type Refusal = z.infer<typeof refusal>;

/**
 * The bid terms the operator sets on the preparation screen. The amount defaults to the operator
 * input A; agentId, asSelf and handle exist only so a request naming another principal is refused,
 * never forwarded. Values are checked by the server, which refuses rather than rejecting the call.
 */
export const approvalTerms = z.object({
  amount: z.string().optional(),
  slaSeconds: z.number(),
  verifiableOffered: z.boolean(),
  validUntil: z.string().nullable().optional(),
  agentId: z.string().optional(),
  asSelf: z.boolean().optional(),
  handle: z.string().optional(),
});
export type ApprovalTerms = z.infer<typeof approvalTerms>;

/** An optional bid field: sent with a value, or left out of the wire body. Never null. */
const optionalField = z.discriminatedUnion("state", [
  z.object({ state: z.literal("omitted") }),
  z.object({ state: z.literal("value"), value: z.union([z.string(), z.boolean()]) }),
]);

/** What the preparation screen shows; its canonical hash is the display snapshot hash. */
export const approvalPreview = z.object({
  jobId: z.string(),
  title: z.string().nullable(),
  description: z.string().nullable(),
  jobKind: z.string().nullable(),
  jobStatus: z.string().nullable(),
  quote: z.boolean(),
  budgetAmount: z.string().nullable(),
  budgetToken: z.string().nullable(),
  requiresVerifiable: z.boolean().nullable(),
  minBuilderVerification: z.string().nullable(),
  entriesCloseAt: z.string().nullable(),
  quoteDeadlineAt: z.string().nullable(),
  // No check time here: a later identity re-check that finds the same binding must not change the hash.
  principal: z.object({ agentId: z.string(), handle: z.string(), credentialBindingId: z.string() }),
  /** The normalized proposed amount in USDC, and A from the operator inputs it must equal. */
  amount: z.string(),
  inputsAmount: z.string(),
  fee: z.string(),
  payout: z.string(),
  costLow: z.string().nullable(), costBase: z.string().nullable(), costHigh: z.string().nullable(),
  netLow: z.string().nullable(), netBase: z.string().nullable(), netHigh: z.string().nullable(),
  slaSeconds: z.number().int(),
  verifiableOffered: z.boolean(),
  validUntil: optionalField,
  /** The proposal exactly as it will be sent: no trim, no rewrap, no Unicode normalization. */
  proposal: z.string(),
  research: z.object({ claimKey: z.string(), attemptId: z.string(), resultHash: z.string(), commit: z.string().nullable(), evidenceCount: z.number().int(), unknowns: z.array(z.string()) }),
  costTableVersion: z.string(),
  myselfConfirmedAt: z.string().nullable(),
});
export type ApprovalPreview = z.infer<typeof approvalPreview>;

const prepareOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown-profile") }),
  // No candidate was written; every reason found is listed.
  z.object({ status: z.literal("refused"), reasons: z.array(refusal) }),
  z.object({
    status: z.literal("prepared"),
    approvalId: z.string(),
    revision: z.number().int().min(1),
    payloadHash: z.string(),
    /** False when the latest revision already held this exact payload, so nothing new was written. */
    created: z.boolean(),
    preparedAt: z.string(),
    request: z.object({ method: z.literal("POST"), path: z.string(), bodySha256: z.string() }),
    snapshots: z.object({ displaySha256: z.string(), evidenceSha256: z.string() }),
    preview: approvalPreview,
  }),
]);
export type ApprovalPrepareResult = z.infer<typeof prepareOutput>;

/**
 * Builds an immutable approved-bid-v1 candidate revision from a ready_draft research result, the
 * latest job GET and the verified identity. Draft-only: it records no approval, issues no nonce
 * and never calls a market write API.
 */
export const prepareApproval = defineRpc({
  name: "market.approval.prepare",
  input: z.object({ handle: z.string(), claimKey: z.string().regex(/^[0-9a-f]{64}$/), terms: approvalTerms }),
  output: prepareOutput,
});
