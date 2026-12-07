import { RETENTION_POLICY, type AuditEvent, type ObservationCounts, type ReviewFlag } from "../../shared/audit";
import { unresolvedStates, type AttemptState } from "../../shared/submission";
import type { ConsumeEvent, LedgerEvent, OutcomeEvent } from "../approval/ledger";

/**
 * The audit view of one ledger event, built field by field. Nothing is spread from the stored
 * event, so a field added to the ledger later is not shown until it is named here; the nonce never is.
 */
export function auditEventOf(event: LedgerEvent, jobOf: (attemptId: string) => string | null): AuditEvent {
  switch (event.kind) {
    case "approval":
      return {
        kind: "approval", eventId: event.eventId, at: event.approvedAt, approvalId: event.approvalId, jobId: event.jobId,
        revision: event.revision, payloadHash: event.payloadHash, evidenceHash: event.evidenceHash, approverId: event.approverId,
        approverVerification: event.approver.verification, expiresAt: event.expiresAt, expiresBy: event.expiresBy,
        policyVersion: event.policyVersion,
        principal: { agentId: event.principal.agentId, credentialBindingId: event.principal.credentialBindingId },
      };
    case "consume":
      return {
        kind: "consume", eventId: event.eventId, at: event.at, attemptId: event.attemptId, approvalEventId: event.approvalEventId,
        approvalId: event.approvalId, jobId: event.jobId, revision: event.revision, payloadHash: event.payloadHash,
        principal: { agentId: event.principal.agentId, credentialBindingId: event.principal.credentialBindingId }, state: event.state,
        request: { method: event.request.method, url: event.request.url, contentType: event.request.contentType, bodySha256: event.request.bodySha256 },
      };
    case "outcome":
      return {
        kind: "outcome", eventId: event.eventId, at: event.at, attemptId: event.attemptId, jobId: jobOf(event.attemptId),
        state: event.state, basis: event.basis, httpStatus: event.httpStatus,
        marketError: event.marketError && { code: event.marketError.code, requestId: event.marketError.requestId },
        bidId: event.bidId,
        comparisons: event.comparisons.map((entry) => ({ source: entry.source, fields: entry.fields.map(({ field, result }) => ({ field, result })) })),
        reconcile: event.reconcile && { reads: event.reconcile.reads, found: event.reconcile.found },
      };
  }
}

/** Every event of the ledger as the auditor sees it, newest first. */
export function auditEventsOf(events: LedgerEvent[]): AuditEvent[] {
  const consumes = consumesOf(events);
  return events.map((event) => auditEventOf(event, (attemptId) => consumes.get(attemptId)?.jobId ?? null)).reverse();
}

function consumesOf(events: LedgerEvent[]): Map<string, ConsumeEvent> {
  const consumes = new Map<string, ConsumeEvent>();
  for (const event of events) if (event.kind === "consume") consumes.set(event.attemptId, event);
  return consumes;
}

/** Each attempt's outcomes in append order. */
function outcomesOf(events: LedgerEvent[]): Map<string, OutcomeEvent[]> {
  const outcomes = new Map<string, OutcomeEvent[]>();
  for (const event of events) if (event.kind === "outcome") outcomes.set(event.attemptId, [...outcomes.get(event.attemptId) ?? [], event]);
  return outcomes;
}

/** An attempt's current state: its last outcome, or `submitting` while it has none. */
export function attemptStateOf(events: LedgerEvent[], attemptId: string): AttemptState {
  let state: AttemptState = "submitting";
  for (const event of events) if (event.kind === "outcome" && event.attemptId === attemptId) state = event.state;
  return state;
}

/**
 * The counts the ledger proves, one per attempt: attempts that were ever unknown, that met a 409,
 * whose reconciliation could not confirm the bid (a re-read that found none or could not read the
 * list, or a 201 left unverified), and that the market rejected. `stale` and `capabilityBlocked`
 * leave no ledger record and are zero here.
 */
export function ledgerCountsOf(events: LedgerEvent[]): ObservationCounts {
  const counts: ObservationCounts = { error: 0, stale: 0, unknown: 0, conflict409: 0, reconcileFailed: 0, capabilityBlocked: 0 };
  for (const outcomes of outcomesOf(events).values()) {
    if (outcomes.some((outcome) => outcome.state === "unknown_submission")) counts.unknown += 1;
    if (outcomes.some((outcome) => outcome.httpStatus === 409)) counts.conflict409 += 1;
    if (outcomes.some((outcome) => outcome.state === "sent_unverified" || (outcome.reconcile !== null && (outcome.reconcile.found === "none" || outcome.reconcile.found === "unreadable")))) {
      counts.reconcileFailed += 1;
    }
    if (outcomes.some((outcome) => outcome.state === "rejected")) counts.error += 1;
  }
  return counts;
}

/**
 * Every attempt that still keeps its job locked, flagged for review once 90 days have passed since
 * its last ledger event, and again every 90 days after. Nothing here changes or releases a lock.
 */
export function reviewsOf(events: LedgerEvent[], now: Date): ReviewFlag[] {
  const outcomes = outcomesOf(events);
  const flags: ReviewFlag[] = [];
  for (const consume of consumesOf(events).values()) {
    const last = outcomes.get(consume.attemptId)?.at(-1) ?? null;
    const state: AttemptState = last?.state ?? "submitting";
    if (!unresolvedStates.includes(state)) continue;
    const since = last?.at ?? consume.at;
    const start = Date.parse(since);
    const elapsed = now.getTime() - start;
    const periods = Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed / RETENTION_POLICY.reviewEveryMs) : 0;
    flags.push({
      attemptId: consume.attemptId, approvalId: consume.approvalId, jobId: consume.jobId, state, since, periods, due: periods > 0,
      nextReviewAt: new Date(start + (periods + 1) * RETENTION_POLICY.reviewEveryMs).toISOString(),
    });
  }
  return flags;
}
