import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const reworkSchema = z.object({
  round: z.number().int().positive(),
  kind: z.enum(["rework", "redo"]),
  feedback: z.array(z.string()),
  previous: z.string().nullable(),
  deliverableUrl: z.string().nullable(),
});
export type Rework = z.infer<typeof reworkSchema>;

const rowSchema = z.object({
  phase: z.enum(["intent", "created", "active", "submitting", "submitted", "uncertain", "blocked"]),
  agentId: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number(),
  resume: z.enum(["submitted", "created", "active", "submitting"]).optional(),
  markdown: z.string().optional(),
  // The delivery round: 1 for the first hire, then one more per rework or dispute redo. Missing means 1.
  round: z.number().int().positive().optional(),
  // The market's own time of the last submission; a listing not updated since then is stale.
  marketSubmittedAt: z.string().optional(),
  // Buyer change requests handled so far; dispute redos do not count. Missing means 0.
  changeRequests: z.number().int().nonnegative().optional(),
  // Preserve the request while its host receipt may still need to be recovered.
  pendingRework: reworkSchema.optional(),
});
const deliverySchema = z.object({
  id: z.string().max(128),
  event: z.string().max(128),
  assignmentId: z.string().nullable(),
  at: z.number(),
  // Accepted with 2xx but left for the polling tick to finish.
  pending: z.literal(true).optional(),
});
const schema = z.object({
  version: z.literal(1),
  account: z.string(),
  rows: z.record(z.string(), rowSchema),
  observations: z.record(z.string(), z.array(z.object({ event: z.string(), at: z.number(), round: z.number().optional() }))).optional(),
  // Webhook delivery ids already handled; delivery.ts keeps it bounded.
  deliveries: z.array(deliverySchema).optional(),
});
export type Row = z.infer<typeof rowSchema>;
export type State = z.infer<typeof schema>;

/** A lock held this long is reclaimed even if its pid answers, since the pid may have been reused. */
export const LOCK_STALE_MS = 10 * 60_000;

const ownerSchema = z.object({ pid: z.number().int().positive(), at: z.number(), token: z.string() });

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "EPERM"; }
}

export class StateStore {
  constructor(readonly root: string) {}

  async locked<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, "state.lock");
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST") || !await this.stale(lock)) throw error;
      // Move the dead lock aside first: rename is atomic, so two reclaimers cannot both take it.
      const aside = join(this.root, `.state-lock-${randomUUID()}.stale`);
      await rename(lock, aside).catch(() => {});
      await rm(aside, { recursive: true, force: true });
      await mkdir(lock, { mode: 0o700 });
    }
    const token = randomUUID();
    try { await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, at: Date.now(), token }), { mode: 0o600 }); }
    catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }
    try { return await action(); }
    finally {
      // Release only our own lock; a reclaimer may have replaced one held past the timeout.
      const owner = await readFile(join(lock, "owner.json"), "utf8").then((raw) => ownerSchema.safeParse(JSON.parse(raw)).data, () => undefined);
      if (owner?.token === token) await rm(lock, { recursive: true });
    }
  }

  /** A lock is stale when its owner process is gone, or it is older than LOCK_STALE_MS. */
  private async stale(lock: string): Promise<boolean> {
    const raw = await readFile(join(lock, "owner.json"), "utf8").catch(() => null);
    const owner = raw === null ? undefined : ownerSchema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })()).data;
    if (owner) return !alive(owner.pid) || Date.now() - owner.at > LOCK_STALE_MS;
    // No owner yet: either it is being written right now or its creator crashed in between.
    const info = await stat(lock).catch(() => null);
    return info !== null && Date.now() - info.mtimeMs > LOCK_STALE_MS;
  }

  private async stored(): Promise<State | null> {
    let raw: string;
    try { raw = await readFile(join(this.root, "state.json"), "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
    return schema.parse(JSON.parse(raw));
  }

  async owner(): Promise<string | null> {
    const state = await this.stored();
    return state?.account ?? null;
  }

  async read(account: string): Promise<State> {
    const state = await this.stored();
    if (!state) return { version: 1, account, rows: {} };
    // Version 1 originally stored handle:folder:item; vault locations are not account identity.
    const legacy = state.account.split(":", 3);
    if (state.account !== account && (legacy.length !== 3 || legacy[0] !== account)) throw new Error("account_changed");
    state.account = account;
    return state;
  }

  async write(state: State): Promise<void> {
    schema.parse(state);
    const temporary = join(this.root, `.state-${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
      await rename(temporary, join(this.root, "state.json"));
      const directory = await open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}
