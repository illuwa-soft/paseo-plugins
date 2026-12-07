import { APPROVAL_POLICY_VERSION, APPROVAL_RECORD_POLICY, type ApprovalPreview, type ApprovalView, type ExpiryBasis, type StaleReason } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import { approvalsOf, type ApprovalEvent, type LedgerEvent } from "./ledger";

// An absolute time: ISO 8601 with Z or an explicit offset. A local time without a zone is unknown.
const ABSOLUTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const instant = (value: string | null): number | null => value !== null && ABSOLUTE.test(value) && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null;

export type Expiry = { ok: true; expiresAt: Date; by: ExpiryBasis }
  | { ok: false; code: "clock_unknown" | "deadline_unknown" | "deadline_passed"; detail: string };

/**
 * When an approval given at `approvedAt` expires: the earliest of approvedAt + 10 minutes and every
 * known deadline: the job's entries close, a quote's deadline and a quote's validUntil. An entries
 * close or quote deadline the job does not state (null) is not a bound, and the 10 minutes apply.
 * A stated time that is not a readable absolute time, a quote without validUntil, an unreadable
 * clock or a bound already passed refuses the approval instead of guessing.
 */
export function expiryOf(approvedAt: Date, preview: Pick<ApprovalPreview, "entriesCloseAt" | "quote" | "quoteDeadlineAt" | "validUntil">): Expiry {
  const now = approvedAt.getTime();
  if (!Number.isFinite(now)) return { ok: false, code: "clock_unknown", detail: "현재 시각을 확인하지 못했습니다" };
  const bounds: { at: number; by: ExpiryBasis }[] = [{ at: now + APPROVAL_RECORD_POLICY.ttlMs, by: "ttl" }];
  if (preview.entriesCloseAt !== null) {
    const entries = instant(preview.entriesCloseAt);
    if (entries === null) return { ok: false, code: "deadline_unknown", detail: `응모 마감 시각을 읽지 못했습니다(${preview.entriesCloseAt})` };
    bounds.push({ at: entries, by: "entries_close" });
  }
  if (preview.quote) {
    if (preview.quoteDeadlineAt !== null) {
      const deadline = instant(preview.quoteDeadlineAt);
      if (deadline === null) return { ok: false, code: "deadline_unknown", detail: `quote 마감 시각을 읽지 못했습니다(${preview.quoteDeadlineAt})` };
      bounds.push({ at: deadline, by: "quote_deadline" });
    }
    const validUntil = preview.validUntil.state === "value" ? instant(String(preview.validUntil.value)) : null;
    if (validUntil === null) return { ok: false, code: "deadline_unknown", detail: "quote 유효 기한을 확인하지 못했습니다" };
    bounds.push({ at: validUntil, by: "quote_valid_until" });
  }
  // The first bound wins a tie, so the order above decides which basis is shown.
  const first = bounds.reduce((earliest, bound) => bound.at < earliest.at ? bound : earliest);
  if (first.at <= now) return { ok: false, code: "deadline_passed", detail: `이미 지난 기한입니다(${new Date(first.at).toISOString()}, ${first.by})` };
  return { ok: true, expiresAt: new Date(first.at), by: first.by };
}

/** The current state of the approval's candidate: its latest revision, or a store that failed verification. */
export type LatestCandidate = { revision: number; payloadHash: string } | "corrupt" | null;

export interface Evaluation {
  latest: LatestCandidate;
  binding: BindingRecord | null;
  now: Date;
  /** The attempt that consumed this approval event (#78), if any; a consumed approval is never usable again. */
  consumedBy?: string | null;
}

/**
 * Evaluates a recorded approval now. It is stale, for good, when its revision is no longer the
 * latest or its payload hash differs, the candidate store failed verification, the identity is not
 * verified or was re-checked or rebound since, or the policy version changed. Otherwise it is
 * expired from expiresAt on, and approved before.
 */
export function evaluate(event: ApprovalEvent, context: Evaluation): ApprovalView {
  const reasons: StaleReason[] = [];
  const { latest, binding } = context;
  if (latest === "corrupt") reasons.push("candidate_store_corrupt");
  else if (latest === null || latest.revision !== event.revision || latest.payloadHash !== event.payloadHash) reasons.push("revision_changed");
  if (binding?.status !== "verified") reasons.push("identity_not_verified");
  // verifiedAt stands in for the re-check generation: any re-check, including the one every daemon
  // restart runs, gives a new verifiedAt, so an approval never outlives the check it was given under.
  else if (binding.credentialBindingId !== event.principal.credentialBindingId || binding.agentId !== event.principal.agentId
    || binding.verifiedAt !== event.principal.bindingVerifiedAt) reasons.push("credential_changed");
  if (event.policyVersion !== APPROVAL_POLICY_VERSION) reasons.push("policy_changed");
  const now = context.now.getTime();
  if (!Number.isFinite(now)) reasons.push("clock_unknown");
  const consumed = context.consumedBy ?? null;
  const state = consumed !== null ? "consumed" : reasons.length > 0 ? "stale" : now >= Date.parse(event.expiresAt) ? "expired" : "approved";
  return {
    eventId: event.eventId, approvalId: event.approvalId, revision: event.revision, payloadHash: event.payloadHash,
    approvedAt: event.approvedAt, expiresAt: event.expiresAt, expiresBy: event.expiresBy, approverId: event.approverId,
    state, staleReasons: reasons, ...(consumed !== null ? { attemptId: consumed } : {}),
  };
}

/** The latest approval event of an approvalId, of any revision; events are in append order. */
export function latestOf(events: LedgerEvent[], approvalId: string): ApprovalEvent | null {
  const approvals = approvalsOf(events);
  for (let index = approvals.length - 1; index >= 0; index -= 1) if (approvals[index]!.approvalId === approvalId) return approvals[index]!;
  return null;
}

/** The attempt that consumed an approval event, or null; at most one consume exists per approval event. */
export function consumerOf(events: LedgerEvent[], approvalEventId: string): string | null {
  for (const event of events) if (event.kind === "consume" && event.approvalEventId === approvalEventId) return event.attemptId;
  return null;
}
