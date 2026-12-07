import { AUDIT_DEFAULT_LIMIT, recordedKinds, type AuditResult, type RetentionSummary } from "../../shared/audit";
import { ApprovalLedger, LedgerCorrupt, type LedgerEvent } from "../approval/ledger";
import { ledgerRoot } from "../approval/service";
import { approvalRoot } from "../approval/store";
import { auditRoot, ObservationStore } from "./observations";
import { auditEventsOf, ledgerCountsOf, reviewsOf } from "./project";

export interface AuditDeps {
  /** Whether a profile with this handle is configured. */
  known(handle: string): Promise<boolean>;
  /** The last cleanup summary of a profile, kept in memory by the scheduler. */
  retention(handle: string): RetentionSummary | null;
  approvalRoot?(handle: string): string;
  auditRoot?(handle: string): string;
  now?(): Date;
}

/**
 * The audit read (#79). It reads the approval ledger and the recorded counts and returns views built
 * field by field: no nonce, header, token, cookie, request body or raw market error ever leaves it.
 * It never writes and never calls the market; a damaged ledger is reported and left as it is.
 */
export function auditService(deps: AuditDeps) {
  const approvals = deps.approvalRoot ?? approvalRoot;
  const audits = deps.auditRoot ?? auditRoot;
  const now = deps.now ?? (() => new Date());

  async function read(input: { handle: string; limit?: number | undefined }): Promise<AuditResult> {
    if (!(await deps.known(input.handle))) return { status: "unknown-profile" };
    let events: LedgerEvent[] = [];
    let ledger: Extract<AuditResult, { status: "ok" }>["ledger"] = { state: "ok" };
    try { events = await new ApprovalLedger(ledgerRoot(approvals(input.handle))).read(); }
    catch (error) { ledger = { state: "corrupt", line: error instanceof LedgerCorrupt ? error.line : null }; }
    const recorded = await new ObservationStore(audits(input.handle)).read().catch(() => null);
    const counts = ledgerCountsOf(events);
    for (const kind of recordedKinds) counts[kind] += recorded?.counts[kind] ?? 0;
    const all = auditEventsOf(events);
    return {
      status: "ok", ledger, events: all.slice(0, input.limit ?? AUDIT_DEFAULT_LIMIT), total: all.length, counts,
      recordedSince: recorded?.since ?? null, reviews: reviewsOf(events, now()), retention: deps.retention(input.handle),
    };
  }

  /** Adds what an RPC answer showed to the profile's recorded counts; a failed write is ignored. */
  async function observe(handle: string, kinds: Parameters<ObservationStore["add"]>[0]): Promise<void> {
    if (kinds.length === 0) return;
    await new ObservationStore(audits(handle), now).add(kinds).catch(() => {});
  }

  return { read, observe };
}
