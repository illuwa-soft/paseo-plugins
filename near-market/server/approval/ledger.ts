import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { expiryBases } from "../../shared/approval";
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

/** The ledger holds a line that is not a valid event; it is kept as is and nothing is appended. */
export class LedgerCorrupt extends Error {
  constructor(readonly line: number) { super(`approval_ledger_corrupt:${line}`); }
}

/** How long an append waits for another holder of the ledger lock: 50 tries, 20 ms apart. */
const LOCK_RETRIES = 50;
const LOCK_RETRY_MS = 20;

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

function parse(raw: string): ApprovalEvent[] {
  if (raw === "") return [];
  const lines = raw.split("\n");
  // Every event ends with a newline, so the text after the last one must be empty.
  if (lines.at(-1) !== "") throw new LedgerCorrupt(lines.length);
  return lines.slice(0, -1).map((line, index) => {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new LedgerCorrupt(index + 1); }
    const event = approvalEvent.safeParse(value);
    if (!event.success) throw new LedgerCorrupt(index + 1);
    return event.data;
  });
}

/** Test seam: runs after the new file is written and synced, before it replaces the ledger. */
export interface LedgerHooks { beforeCommit?(): Promise<void> }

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
  async read(): Promise<ApprovalEvent[]> { return parse(await this.raw()); }

  /**
   * Reads the events under the lock and lets `decide` return an event to append, or none. The
   * decision and the append happen under one lock, so two callers cannot both append for the same state.
   */
  async transact<T>(decide: (events: ApprovalEvent[]) => { event: ApprovalEvent | null; value: T }): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const action = async () => {
      const raw = await this.raw();
      const { event, value } = decide(parse(raw));
      if (event) await this.commit(raw + `${JSON.stringify(approvalEvent.parse(event))}\n`);
      return value;
    };
    // The directory lock refuses a live holder with EEXIST; wait briefly for it instead of failing.
    for (let attempt = 0; ; attempt += 1) {
      try { return await this.lock.locked(action); }
      catch (error) {
        if (!isCode(error, "EEXIST") || attempt >= LOCK_RETRIES) throw error;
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
      const directory = await open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}
