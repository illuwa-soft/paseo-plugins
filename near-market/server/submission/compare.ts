import { z } from "zod";
import type { ApprovalPreview } from "../../shared/approval";
import { compareDecimal, isDecimal } from "../../shared/decimal";
import { bidIdSchema, type AttemptState, type ComparedField, type Comparison, type FieldResult, type ReadbackFinding } from "../../shared/submission";
import { marketErrorFields } from "../recommend/collect";

/** The bid the approval allows, as the comparisons need it. */
export interface BidSnapshot {
  jobId: string;
  agentId: string;
  amount: string;
  proposal: string;
  slaSeconds: number;
  verifiableOffered: boolean;
  /** null when the approved body leaves validUntil out. */
  validUntil: string | null;
}

export function snapshotOf(preview: ApprovalPreview): BidSnapshot {
  return {
    jobId: preview.jobId, agentId: preview.principal.agentId, amount: preview.amount, proposal: preview.proposal,
    slaSeconds: preview.slaSeconds, verifiableOffered: preview.verifiableOffered,
    validUntil: preview.validUntil.state === "value" ? String(preview.validUntil.value) : null,
  };
}

const loose = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
/** A bid as the market returns it; every field is optional and a malformed one counts as missing. */
const bidRow = z.object({
  // The same limit as the ledger: an id the ledger would not store counts as missing.
  bidId: loose(bidIdSchema),
  jobId: loose(z.string().min(1)),
  bidderAgentId: loose(z.string().min(1)),
  amount: loose(z.union([z.string(), z.number()]).transform(String)),
  proposal: loose(z.string()),
  slaSeconds: loose(z.number()),
  verifiableOffered: loose(z.boolean()),
  validUntil: loose(z.string().nullable()),
});
export type BidRow = z.infer<typeof bidRow>;

/** Reads a bid record; anything that is not an object gives a bid with every field missing. */
export function bidRowOf(value: unknown): BidRow {
  return bidRow.safeParse(typeof value === "object" && value !== null ? value : {}).data ?? {};
}

const result = (present: boolean, equal: boolean): FieldResult => !present ? "missing" : equal ? "match" : "mismatch";
const sameInstant = (a: string, b: string) => !Number.isNaN(Date.parse(a)) && Date.parse(a) === Date.parse(b);

/**
 * Compares a bid the market returned with the approval snapshot, field by field. The amount is
 * compared by numeric value (12.5 equals 12.50), the proposal as the exact same string, validUntil
 * as the same instant. A field the market did not return is `missing`, never a match.
 */
export function compareBid(row: BidRow, snapshot: BidSnapshot, source: Comparison["source"]): Comparison {
  const fields: { field: ComparedField; result: FieldResult }[] = [
    { field: "bidId", result: row.bidId === undefined ? "missing" : "match" },
    { field: "jobId", result: result(row.jobId !== undefined, row.jobId === snapshot.jobId) },
    { field: "bidderAgentId", result: result(row.bidderAgentId !== undefined, row.bidderAgentId === snapshot.agentId) },
    { field: "amount", result: result(row.amount !== undefined, row.amount !== undefined && isDecimal(row.amount) && compareDecimal(row.amount, snapshot.amount) === 0) },
    { field: "proposal", result: result(row.proposal !== undefined, row.proposal === snapshot.proposal) },
    { field: "slaSeconds", result: result(row.slaSeconds !== undefined, row.slaSeconds === snapshot.slaSeconds) },
    { field: "verifiableOffered", result: result(row.verifiableOffered !== undefined, row.verifiableOffered === snapshot.verifiableOffered) },
  ];
  if (snapshot.validUntil !== null) {
    const value = row.validUntil;
    fields.push({ field: "validUntil", result: result(value !== undefined && value !== null, typeof value === "string" && sameInstant(value, snapshot.validUntil)) });
  }
  return { source, fields };
}

/** The fields a bid must show, and match, to count as the approved bid. */
const CORE: readonly ComparedField[] = ["bidId", "jobId", "amount", "proposal"];

/** No field differs, and every core field is present and equal. */
export function agrees(comparison: Comparison): boolean {
  return comparison.fields.every(({ field, result }) => result !== "mismatch" && (!CORE.includes(field) || result === "match"));
}

/** The agent's own bids on one job, newest information as the market lists it. */
export function bidsOnJob(bids: readonly unknown[], jobId: string): BidRow[] {
  return bids.map(bidRowOf).filter((row) => row.jobId === jobId);
}

/** What a read of the agent's own bids says about the job: one agreeing bid, a differing one, or none. */
export function findingOf(rows: readonly BidRow[], snapshot: BidSnapshot): { found: ReadbackFinding; row: BidRow | null; comparison: Comparison | null } {
  if (rows.length === 0) return { found: "none", row: null, comparison: null };
  const compared = rows.map((row) => ({ row, comparison: compareBid(row, snapshot, "readback") }));
  const match = compared.find(({ comparison }) => agrees(comparison));
  if (match) return { found: "match", ...match };
  return { found: "differ", ...compared[0]! };
}

/** The first classification of a POST answer, before any re-read. */
export type Classified =
  | { kind: "created"; bidId: string | null; comparison: Comparison | null }
  | { kind: "conflict" }
  | { kind: "rejected" }
  | { kind: "unknown" };

/** Statuses after which the market said it refused the bid, if the answer clearly came from it. */
const REJECTING = new Set([400, 401, 403, 404]);

/**
 * Classifies one POST answer. 201 with a readable JSON body is created (and compared); 409 needs a
 * re-read; 400/401/403/404 are a rejection only when the body carries a market error code, since
 * otherwise the answer may not have come from the market; any other status is unknown.
 */
export function classify(response: { status: number; text: string }, snapshot: BidSnapshot): Classified {
  if (response.status === 201) {
    let body: unknown;
    try { body = JSON.parse(response.text); } catch { return { kind: "unknown" }; }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return { kind: "unknown" };
    const row = bidRowOf(body);
    return { kind: "created", bidId: row.bidId ?? null, comparison: compareBid(row, snapshot, "response") };
  }
  if (response.status === 409) return { kind: "conflict" };
  if (REJECTING.has(response.status) && marketErrorFields(response.text).code !== null) return { kind: "rejected" };
  return { kind: "unknown" };
}

/** The state after a re-read that follows a 409 or an unclear answer. */
export function settledBy(found: ReadbackFinding): Extract<AttemptState, "existing_match" | "conflict"> | null {
  if (found === "match") return "existing_match";
  if (found === "differ") return "conflict";
  return null;
}
