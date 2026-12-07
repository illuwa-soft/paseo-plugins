import { link, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonNegativeDecimal } from "../../shared/economics";
import { claimStates, type ResearchBudget, type ResearchCost } from "../../shared/research";
import { rejectionCodes, researchResult, stateReasons, CHECKPOINT_FILE, RESULT_FILE, type ResearchResult } from "../../shared/research-status";
import { workerRoot } from "../poller";
import { canonical, sha256 } from "../recommend/canonical";
import type { ClaimKeyParts, StoredBundle } from "./bundle";

/** A profile's research directory: the criteria snapshot, bundles, claims, results and the pre-award budget. */
export function researchRoot(handle: string): string {
  return join(workerRoot(), "research", sha256(handle));
}

/** The same directory relative to PASEO_HOME, for paths shown to a person or written into a bundle. */
export function researchRelative(handle: string): string {
  return join("plugin-data", "near-market", "research", sha256(handle));
}

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

/** Writes `text` to a fresh temporary file in `directory` and fsyncs it; the caller links or renames it. */
async function staged<T>(directory: string, text: string, place: (temporary: string) => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.tmp-${randomUUID()}`);
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    const result = await place(temporary);
    const handle = await open(directory, "r");
    try { await handle.sync(); } finally { await handle.close(); }
    return result;
  } finally { await rm(temporary, { force: true }); }
}

/**
 * Bundles by their hash. A bundle is written once and never replaced: `link` fails with EEXIST for
 * a bundle already stored, and since the name is the content hash, the stored one is the same bundle.
 */
export class BundleStore {
  constructor(readonly root: string) {}
  private get directory() { return join(this.root, "bundles"); }

  async save(bundle: StoredBundle): Promise<void> {
    await staged(this.directory, JSON.stringify(bundle), async (temporary) => {
      try { await link(temporary, join(this.directory, `${bundle.bundleHash}.json`)); }
      catch (error) { if (!isCode(error, "EEXIST")) throw error; }
    });
  }

  /** Reads a bundle back and checks that its content still hashes to its name. */
  async read(bundleHash: string): Promise<StoredBundle> {
    const stored = JSON.parse(await readFile(join(this.directory, `${bundleHash}.json`), "utf8")) as StoredBundle;
    const { bundleHash: _hash, ...content } = stored;
    if (stored.bundleHash !== bundleHash || sha256(canonical(content)) !== bundleHash) throw new Error("bundle_hash_mismatch");
    return stored;
  }
}

const cost = z.object({ capUSDC: z.string(), incurredUSDC: z.string(), reservedUSDC: z.string(), remainingUSDC: z.string() });

/** An attempt a resume superseded, with the cost and wall-clock time it counts against the claim's limits. */
const pastAttempt = z.object({
  attemptId: z.string(),
  number: z.number().int().min(1),
  state: z.enum(["interrupted", "failed"]),
  reason: z.enum(stateReasons).nullable(),
  agentId: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string(),
  reservedUSDC: z.string(),
  incurredUSDC: z.string(),
  /** True when the cost was not metered and the attempt's whole reservation is counted instead. */
  estimated: z.boolean(),
  minutesUsed: z.number().int().min(0),
});
export type PastAttempt = z.infer<typeof pastAttempt>;

/** The id of a claim's n-th attempt: deterministic, so a claim written before attempts existed names its first one. */
export function attemptIdOf(claimKey: string, number: number): string {
  return sha256(`${claimKey}:attempt:${number}`).slice(0, 32);
}

const claimSchema = z.object({
  schema: z.literal("near-market.research-claim.v1"),
  claimKey: z.string(),
  key: z.object({ jobId: z.string(), snapshotHash: z.string(), criteriaHash: z.string(), scopeHash: z.string() }),
  bundleHash: z.string(),
  state: z.enum(claimStates),
  agentId: z.string().nullable(),
  cost,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** A short failure code from the executor's start; never its message, which could carry anything. */
  error: z.string().nullable(),
  // The current attempt (#75). A claim written before attempts existed reads as its first attempt.
  attemptNumber: z.number().int().min(1).default(1),
  attemptId: z.string().nullable().default(null),
  attemptStartedAt: z.string().nullable().default(null),
  previous: z.array(pastAttempt).default([]),
}).transform((claim) => ({
  ...claim,
  attemptId: claim.attemptId ?? attemptIdOf(claim.claimKey, claim.attemptNumber),
  attemptStartedAt: claim.attemptStartedAt ?? claim.createdAt,
}));
export type Claim = z.output<typeof claimSchema>;

/**
 * Active research claims, one file per dedupe key. Creating one links a staged file to the key's
 * name, so of any number of concurrent requests exactly one wins and the rest read the winner's
 * claim. Only the winner updates its claim afterwards, by an atomic rename.
 */
export class ClaimStore {
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private get directory() { return join(this.root, "claims"); }
  private path(claimKey: string) { return join(this.directory, `${claimKey}.json`); }

  async read(claimKey: string): Promise<Claim | null> {
    try { return claimSchema.parse(JSON.parse(await readFile(this.path(claimKey), "utf8"))); }
    catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
  }

  /** Takes the claim for a key, or returns the claim that already holds it. */
  async acquire(claimKey: string, key: ClaimKeyParts, bundleHash: string, claimCost: ResearchCost): Promise<{ won: true; claim: Claim } | { won: false; claim: Claim }> {
    const at = this.now().toISOString();
    const claim: Claim = { schema: "near-market.research-claim.v1", claimKey, key, bundleHash, state: "starting", agentId: null, cost: claimCost, createdAt: at, updatedAt: at, error: null,
      attemptNumber: 1, attemptId: attemptIdOf(claimKey, 1), attemptStartedAt: at, previous: [] };
    const won = await staged(this.directory, JSON.stringify(claim), async (temporary) => {
      try { await link(temporary, this.path(claimKey)); return true; }
      catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
    });
    if (won) return { won: true, claim };
    const existing = await this.read(claimKey);
    if (!existing) throw new Error("claim_vanished");
    return { won: false, claim: existing };
  }

  async update(claim: Claim, patch: Partial<Pick<Claim, "state" | "agentId" | "cost" | "error" | "attemptNumber" | "attemptId" | "attemptStartedAt" | "previous">>): Promise<Claim> {
    const next = claimSchema.parse({ ...claim, ...patch, updatedAt: this.now().toISOString() });
    await staged(this.directory, JSON.stringify(next), (temporary) => rename(temporary, this.path(claim.claimKey)));
    return next;
  }

  /** Every claim of the profile; a damaged file is skipped rather than failing the whole read. */
  async list(): Promise<Claim[]> {
    let names: string[];
    try { names = await readdir(this.directory); }
    catch (error) { if (isCode(error, "ENOENT")) return []; throw error; }
    const claims = await Promise.all(names.filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).map((name) => this.read(name.slice(0, -5)).catch(() => null)));
    return claims.filter((claim): claim is Claim => claim !== null);
  }

  /**
   * Takes the right to start attempt `number` of a claim. Like `acquire`, a link either creates the
   * marker or fails with EEXIST, so of any number of concurrent resumes exactly one starts the attempt.
   */
  async takeAttempt(claimKey: string, number: number): Promise<boolean> {
    const marker = { claimKey, attemptNumber: number, at: this.now().toISOString() };
    return staged(this.directory, JSON.stringify(marker), async (temporary) => {
      try { await link(temporary, this.attemptMarker(claimKey, number)); return true; }
      catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
    });
  }

  /**
   * Removes an attempt marker whose resume never recorded its attempt (a crash or a failed write
   * between the two), so the attempt can be taken again. Only the caller that checked the claim
   * still holds the previous attempt and that no resume is in flight may call it.
   */
  async releaseAttempt(claimKey: string, number: number): Promise<void> {
    try { await unlink(this.attemptMarker(claimKey, number)); }
    catch (error) { if (!isCode(error, "ENOENT")) throw error; }
  }

  private attemptMarker(claimKey: string, number: number) { return join(this.directory, `${claimKey}.attempt-${number}.lock`); }
}

const budgetSchema = z.object({ remainingPreAwardBudget: nonNegativeDecimal.nullable(), updatedAt: z.string().nullable() });

/** The remaining pre-award research budget, an operator input the daemon stores; replaced atomically. */
export class BudgetStore {
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private get path() { return join(this.root, "budget.json"); }

  /** A missing or damaged file reads as no budget, which keeps paid research blocked instead of failing the RPC. */
  async read(): Promise<ResearchBudget> {
    let text: string;
    try { text = await readFile(this.path, "utf8"); }
    catch (error) { if (isCode(error, "ENOENT")) return { remainingPreAwardBudget: null, updatedAt: null }; throw error; }
    try { return budgetSchema.parse(JSON.parse(text)); }
    catch { return { remainingPreAwardBudget: null, updatedAt: null }; }
  }

  async save(remainingPreAwardBudget: string | null): Promise<ResearchBudget> {
    const budget: ResearchBudget = { remainingPreAwardBudget, updatedAt: this.now().toISOString() };
    await staged(this.root, JSON.stringify(budget), (temporary) => rename(temporary, this.path));
    return budget;
  }
}

const registeredSchema = z.object({ registeredAt: z.string(), result: researchResult });
export type Registered = z.infer<typeof registeredSchema>;
const rejectionSchema = z.object({ code: z.enum(rejectionCodes), detail: z.string(), at: z.string(), file: z.enum([RESULT_FILE, CHECKPOINT_FILE]) });
export type Rejection = z.infer<typeof rejectionSchema>;

/**
 * Registered results and the last refusal, per claim attempt. A registered result is a server copy
 * written once by link, so what the executor later writes to its return location never changes it.
 */
export class ResultStore {
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private path(kind: "registered", claimKey: string, attemptId: string) { return join(this.root, kind, claimKey, `${attemptId}.json`); }
  private rejectionPath(claimKey: string, attemptId: string, file: Rejection["file"]) { return join(this.root, "rejections", claimKey, `${attemptId}.${file}`); }

  async registered(claimKey: string, attemptId: string): Promise<Registered | null> {
    try { return registeredSchema.parse(JSON.parse(await readFile(this.path("registered", claimKey, attemptId), "utf8"))); }
    catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
  }

  /** Registers a verified result; when another request registered it first, that copy stands. */
  async register(claimKey: string, attemptId: string, result: ResearchResult): Promise<Registered> {
    const record: Registered = { registeredAt: this.now().toISOString(), result };
    const target = this.path("registered", claimKey, attemptId);
    const won = await staged(join(this.root, "registered", claimKey), JSON.stringify(record), async (temporary) => {
      try { await link(temporary, target); return true; }
      catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
    });
    if (won) return record;
    const stored = await this.registered(claimKey, attemptId);
    if (!stored) throw new Error("registration_vanished");
    return stored;
  }

  /** The last refusal of one returned file of an attempt; a missing or damaged record reads as none. */
  async rejection(claimKey: string, attemptId: string, file: Rejection["file"]): Promise<Rejection | null> {
    try { return rejectionSchema.parse(JSON.parse(await readFile(this.rejectionPath(claimKey, attemptId, file), "utf8"))); }
    catch { return null; }
  }

  /** Records why a returned file was refused; an unchanged reason keeps its first time and writes nothing. */
  async reject(claimKey: string, attemptId: string, refusal: Omit<Rejection, "at">): Promise<Rejection> {
    const current = await this.rejection(claimKey, attemptId, refusal.file);
    if (current && current.code === refusal.code && current.detail === refusal.detail && current.file === refusal.file) return current;
    const record: Rejection = { ...refusal, at: this.now().toISOString() };
    await staged(join(this.root, "rejections", claimKey), JSON.stringify(record), (temporary) => rename(temporary, this.rejectionPath(claimKey, attemptId, refusal.file)));
    return record;
  }
}
