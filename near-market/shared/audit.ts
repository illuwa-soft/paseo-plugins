import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { expiryBases } from "./approval";
import { RECOMMENDATION_POLICY } from "./recommendation";
import { attemptStates, comparison, marketErrorView, outcomeBases, readbackFindings } from "./submission";

const DAY = 24 * 60 * 60_000;

/**
 * Retention policy (#69, #79). Changing a value means a new version. Every age is measured from the
 * time recorded in the data itself, never from the time a cleanup happens to run, so the same data
 * and clock always give the same result.
 */
export const RETENTION_POLICY = {
  version: "retention-v1",
  /** Research material and approval candidates that never got an approval: removed 30 days after their last activity. */
  unapprovedMs: 30 * DAY,
  /** Approval and submission evidence: replaced by a tombstone 90 days after it was settled. */
  evidenceMs: 90 * DAY,
  /** A tombstone (hashes, states and times only) stays 365 days after it replaced the evidence. */
  tombstoneMs: 365 * DAY,
  /**
   * An attempt that keeps its job locked (`submitting`, `unknown_submission`, `sent_unverified`) is
   * never removed; it is flagged for review again every 90 days.
   */
  reviewEveryMs: 90 * DAY,
  /** Recommendation runs follow the recommendation policy's 30 days; the newest run stays on show. */
  runMs: RECOMMENDATION_POLICY.maxRunAgeMs,
  keepNewestRun: true,
  /** How often the cleanup runs, and how long after the plugin starts it runs first. */
  intervalMs: DAY,
  firstRunDelayMs: 60_000,
} as const;

// ---------------------------------------------------------------------------------------------
// Audit events: the approval ledger as an auditor reads it. Every view below is built field by
// field from a stored event and is strict, so a value the view does not name can never be shown.
// The one-time nonce is left out; the ledger holds no header, token, cookie or proposal text.
// ---------------------------------------------------------------------------------------------

const principalView = z.object({ agentId: z.string(), credentialBindingId: z.string() }).strict();

export const auditApprovalEvent = z.object({
  kind: z.literal("approval"),
  eventId: z.string(),
  /** When it happened: approvedAt for an approval, the event time otherwise. */
  at: z.string(),
  approvalId: z.string(),
  jobId: z.string(),
  revision: z.number().int(),
  payloadHash: z.string(),
  evidenceHash: z.string(),
  approverId: z.string(),
  approverVerification: z.literal("client-supplied"),
  expiresAt: z.string(),
  expiresBy: z.enum(expiryBases),
  policyVersion: z.string(),
  principal: principalView,
}).strict();

export const auditConsumeEvent = z.object({
  kind: z.literal("consume"),
  eventId: z.string(),
  at: z.string(),
  attemptId: z.string(),
  approvalEventId: z.string(),
  approvalId: z.string(),
  jobId: z.string(),
  revision: z.number().int(),
  payloadHash: z.string(),
  principal: principalView,
  state: z.literal("submitting"),
  request: z.object({ method: z.literal("POST"), url: z.string(), contentType: z.string(), bodySha256: z.string() }).strict(),
}).strict();

export const auditOutcomeEvent = z.object({
  kind: z.literal("outcome"),
  eventId: z.string(),
  at: z.string(),
  attemptId: z.string(),
  /** The job of the attempt, from its consume event; null when the ledger holds no consume for it. */
  jobId: z.string().nullable(),
  state: z.enum(attemptStates),
  basis: z.enum(outcomeBases),
  httpStatus: z.number().int().nullable(),
  /** Only the allowed fields of a market error body (#71): its code and request id. */
  marketError: marketErrorView.nullable(),
  bidId: z.string().nullable(),
  comparisons: z.array(comparison),
  reconcile: z.object({ reads: z.number().int(), found: z.enum(readbackFindings) }).strict().nullable(),
}).strict();

export const auditEvent = z.discriminatedUnion("kind", [auditApprovalEvent, auditConsumeEvent, auditOutcomeEvent]);
export type AuditEvent = z.infer<typeof auditEvent>;

// ---------------------------------------------------------------------------------------------
// Observation counts.
// ---------------------------------------------------------------------------------------------

/**
 * What is counted. `unknown`, `conflict409` and `reconcileFailed` are read from the ledger, one per
 * attempt. `stale` and `capabilityBlocked` are refusals that leave no ledger record, so the daemon
 * records them as it answers. `error` is both: rejected attempts in the ledger plus refusals caused
 * by a failure (a store that could not be read or written, a market read that failed).
 */
export const observationKinds = ["error", "stale", "unknown", "conflict409", "reconcileFailed", "capabilityBlocked"] as const;
export type ObservationKind = typeof observationKinds[number];
const count = z.number().int().min(0);
export const observationCounts = z.object({
  error: count, stale: count, unknown: count, conflict409: count, reconcileFailed: count, capabilityBlocked: count,
}).strict();
export type ObservationCounts = Record<ObservationKind, number>;

/** The kinds the daemon records itself, as it answers an RPC. */
export const recordedKinds = ["error", "stale", "capabilityBlocked"] as const;
export type RecordedKind = typeof recordedKinds[number];

// ---------------------------------------------------------------------------------------------
// Review flags and the cleanup summary.
// ---------------------------------------------------------------------------------------------

/** An attempt that keeps its job locked, flagged for review every 90 days since its last event. */
export const reviewFlag = z.object({
  attemptId: z.string(),
  approvalId: z.string(),
  jobId: z.string(),
  state: z.enum(attemptStates),
  /** The time of the attempt's last ledger event, which the 90-day periods are counted from. */
  since: z.string(),
  /** Whole 90-day periods passed since then; 0 means no review is due yet. */
  periods: z.number().int().min(0),
  due: z.boolean(),
  nextReviewAt: z.string(),
}).strict();
export type ReviewFlag = z.infer<typeof reviewFlag>;

export const retentionSkips = ["ledger_corrupt", "ledger_unreadable", "candidate_unreadable", "tombstone_unreadable", "claim_unreadable", "runs_failed"] as const;
export type RetentionSkip = typeof retentionSkips[number];

export const retentionSummary = z.object({
  policyVersion: z.string(),
  at: z.string(),
  /** Jobs whose unapproved candidates were removed after 30 days. */
  unapprovedRemoved: z.number().int().min(0),
  /** Jobs whose approval and submission evidence was replaced by a tombstone after 90 days. */
  tombstoned: z.number().int().min(0),
  /** Tombstones removed 365 days after they were written. */
  tombstonesRemoved: z.number().int().min(0),
  /** Research claims (with their bundle, results and refusals) removed after 30 days. */
  researchRemoved: z.number().int().min(0),
  /** Old recommendation runs removed. */
  runsRemoved: z.number().int().min(0),
  /** Jobs kept because an attempt still locks them. */
  lockedKept: z.number().int().min(0),
  /** What could not be checked and was therefore left as it is. */
  skipped: z.array(z.enum(retentionSkips)),
  /** A short code when the cleanup stopped early; nothing it had not finished was removed. */
  error: z.string().nullable(),
}).strict();
export type RetentionSummary = z.infer<typeof retentionSummary>;

const auditOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("unknown-profile") }),
  z.object({
    status: z.literal("ok"),
    /** Whether the approval ledger could be read. A damaged ledger is left as is and shows nothing. */
    ledger: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ok") }),
      z.object({ state: z.literal("corrupt"), line: z.number().int().nullable() }),
    ]),
    /** Newest first, at most `limit`. */
    events: z.array(auditEvent),
    total: z.number().int().min(0),
    counts: observationCounts,
    /** Since when the daemon has recorded its own counts; null when it has recorded none. */
    recordedSince: z.string().nullable(),
    reviews: z.array(reviewFlag),
    /** The last cleanup of this profile since the plugin started; null before the first one. */
    retention: retentionSummary.nullable(),
  }).strict(),
]);
export type AuditResult = z.infer<typeof auditOutput>;

/**
 * Reads a profile's approval ledger for an auditor (#79): approvals, attempts, revisions,
 * principals, actors, times, hashes, comparisons, state changes, HTTP statuses and reconciliation,
 * with the observation counts and review flags. Read only: it never writes and never calls the market.
 */
export const readAudit = defineRpc({
  name: "market.audit",
  input: z.object({ handle: z.string(), limit: z.number().int().min(1).max(500).optional() }),
  output: auditOutput,
});

export const AUDIT_DEFAULT_LIMIT = 100;
