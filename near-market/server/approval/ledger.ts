import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { expiryBases } from "../../shared/approval";
import { attemptStates, bidIdSchema, comparison, marketErrorView, outcomeBases, readbackFindings } from "../../shared/submission";
import { StateStore } from "../state";

/** The ledger file inside a profile's ledger directory. */
export const LEDGER_FILE = "approvals.jsonl";
/** Every stored enum and field below belongs to this version; changing one needs a new version. */
export const LEDGER_SCHEMA = "approval-ledger-v1";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const iso = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "iso_time");

/**
 * One approval event. Strict: a field the schema does not name (a header, a token) is refused on
 * write and on read, so nothing but these values can enter the file.
 */
export const approvalEvent = z.object({
  schema: z.literal(LEDGER_SCHEMA),
  kind: z.literal("approval"),
  /** A fresh id per event; never the job-level approvalId. */
  eventId: z.string().uuid(),
  approvalId: z.string().regex(/^[0-9a-f]{32}$/),
  revision: z.number().int().min(1),
  payloadHash: hex64,
  /** The candidate's snapshots.evidenceSha256. */
  evidenceHash: hex64,
  /** `<serverId>/<connectionId>`, both sent by the client; display text about it is added when shown, never stored. */
  approverId: z.string(),
  approver: z.object({
    serverId: z.string(),
    connectionId: z.string(),
    verification: z.literal("client-supplied"),
  }).strict(),
  approvedAt: iso,
  expiresAt: iso,
  expiresBy: z.enum(expiryBases),
  nonce: z.string(),
  policyVersion: z.string(),
  jobId: z.string(),
  /** The identity the approval was given under; any change makes it stale. */
  principal: z.object({
    agentId: z.string(),
    credentialBindingId: z.string(),
    bindingVerifiedAt: z.number().nullable(),
  }).strict(),
}).strict();
export type ApprovalEvent = z.infer<typeof approvalEvent>;

/** The bid-attempt events (#78) share the approval ledger, so consuming an approval and recording it are one append. */
export const ATTEMPT_SCHEMA = "bid-attempt-v1";

/**
 * Consumes one approval event for one submission attempt, written and synced before the POST. It
 * holds the exact request that will be sent (method, URL, Content-Type and the body hash), never a
 * header value or the body itself.
 */
export const consumeEvent = z.object({
  schema: z.literal(ATTEMPT_SCHEMA),
  kind: z.literal("consume"),
  eventId: z.string().uuid(),
  /** The approval event this attempt consumes; at most one consume per approval event. */
  approvalEventId: z.string().uuid(),
  approvalId: z.string().regex(/^[0-9a-f]{32}$/),
  revision: z.number().int().min(1),
  payloadHash: hex64,
  jobId: z.string(),
  attemptId: z.string().uuid(),
  principal: z.object({ agentId: z.string(), credentialBindingId: z.string() }).strict(),
  at: iso,
  state: z.literal("submitting"),
  request: z.object({
    method: z.literal("POST"),
    url: z.string().url(),
    contentType: z.literal("application/json"),
    bodySha256: hex64,
  }).strict(),
}).strict();
export type ConsumeEvent = z.infer<typeof consumeEvent>;

/** What became of an attempt. Only allowed fields of a market error body are kept. */
export const outcomeEvent = z.object({
  schema: z.literal(ATTEMPT_SCHEMA),
  kind: z.literal("outcome"),
  eventId: z.string().uuid(),
  attemptId: z.string().uuid(),
  at: iso,
  state: z.enum(attemptStates).exclude(["submitting"]),
  basis: z.enum(outcomeBases),
  httpStatus: z.number().int().nullable(),
  marketError: marketErrorView.nullable(),
  bidId: bidIdSchema.nullable(),
  comparisons: z.array(comparison),
  reconcile: z.object({ reads: z.number().int().min(0), found: z.enum(readbackFindings) }).strict().nullable(),
}).strict();
export type OutcomeEvent = z.infer<typeof outcomeEvent>;

export const ledgerEvent = z.discriminatedUnion("kind", [approvalEvent, consumeEvent, outcomeEvent]);
export type LedgerEvent = z.infer<typeof ledgerEvent>;

/** The approval events of a ledger, in append order. */
export function approvalsOf(events: LedgerEvent[]): ApprovalEvent[] {
  return events.filter((event): event is ApprovalEvent => event.kind === "approval");
}

/** The ledger holds a line that is not a valid event; it is kept as is and nothing is appended. */
export class LedgerCorrupt extends Error {
  constructor(readonly line: number) { super(`approval_ledger_corrupt:${line}`); }
}

/** How long an append waits for another holder of the ledger lock: 50 tries, 20 ms apart. */
const LOCK_RETRIES = 50;
const LOCK_RETRY_MS = 20;

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

function parse(raw: string): LedgerEvent[] {
  if (raw === "") return [];
  const lines = raw.split("\n");
  // Every event ends with a newline, so the text after the last one must be empty.
  if (lines.at(-1) !== "") throw new LedgerCorrupt(lines.length);
  return lines.slice(0, -1).map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new LedgerCorrupt(index + 1); }
    const event = ledgerEvent.safeParse(value);
    if (!event.success) throw new LedgerCorrupt(index + 1);
    return event.data;
  });
}

/**
 * Test seams: `beforeCommit` runs after the new file is written and synced, before it replaces the
 * ledger; `afterRename` runs after it replaced the ledger, before the directory is synced.
 */
export interface LedgerHooks { beforeCommit?(): Promise<void>; afterRename?(): Promise<void> }

/**
 * A profile's append-only approval ledger (JSONL) in plugin-data. Appends run under the same
 * exclusive directory lock as StateStore. The existing bytes plus the new line are written to a
 * staged file, synced, and renamed over the ledger, then the directory is synced: a failure at any
 * step leaves the previous ledger exactly as it was. Events are never changed or removed; a change
 * is a new event.
 */
export class ApprovalLedger {
  private readonly lock: StateStore;
  constructor(readonly root: string, private readonly hooks: LedgerHooks = {}) { this.lock = new StateStore(root); }
  get file(): string { return join(this.root, LEDGER_FILE); }

  private async raw(): Promise<string> {
    try { return await readFile(this.file, "utf8"); }
    catch (error) { if (isCode(error, "ENOENT")) return ""; throw error; }
  }

  /** Every event, oldest first. Throws LedgerCorrupt when a line is not a valid event. */
  async read(): Promise<LedgerEvent[]> { return parse(await this.raw()); }

  /**
   * Reads the events under the lock and lets `decide` return an event to append, or none. The
   * decision and the append happen under one lock, so two callers cannot both append for the same state.
   * `decide` may be async; whatever it awaits runs under the lock too. `lockRetries` sets how many
   * times a busy lock is tried again, 20 ms apart, before EEXIST is thrown; a caller with its own
   * longer wait passes 0.
   */
  async transact<T>(
    decide: (events: LedgerEvent[]) => { event: LedgerEvent | null; value: T } | Promise<{ event: LedgerEvent | null; value: T }>,
    options: { lockRetries?: number } = {},
  ): Promise<T> {
    const retries = options.lockRetries ?? LOCK_RETRIES;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const action = async () => {
      const raw = await this.raw();
      const { event, value } = await decide(parse(raw));
      if (event) await this.commit(raw + `${JSON.stringify(ledgerEvent.parse(event))}\n`);
      return value;
    };
    // The directory lock refuses a live holder with EEXIST; wait briefly for it instead of failing.
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.lock.locked(action); }
      catch (error) {
        if (!isCode(error, "EEXIST") || attempt >= retries) throw error;
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
  }

  private async commit(text: string): Promise<void> {
    const temporary = join(this.root, `.ledger-${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
      await this.hooks.beforeCommit?.();
      await rename(temporary, this.file);
      await this.hooks.afterRename?.();
      const directory = await open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}
