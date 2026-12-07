import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonNegativeDecimal } from "../../shared/economics";
import { claimStates, type ResearchBudget, type ResearchCost } from "../../shared/research";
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
});
export type Claim = z.infer<typeof claimSchema>;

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
    const claim: Claim = { schema: "near-market.research-claim.v1", claimKey, key, bundleHash, state: "starting", agentId: null, cost: claimCost, createdAt: at, updatedAt: at, error: null };
    const won = await staged(this.directory, JSON.stringify(claim), async (temporary) => {
      try { await link(temporary, this.path(claimKey)); return true; }
      catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
    });
    if (won) return { won: true, claim };
    const existing = await this.read(claimKey);
    if (!existing) throw new Error("claim_vanished");
    return { won: false, claim: existing };
  }

  async update(claim: Claim, patch: Partial<Pick<Claim, "state" | "agentId" | "cost" | "error">>): Promise<Claim> {
    const next = claimSchema.parse({ ...claim, ...patch, updatedAt: this.now().toISOString() });
    await staged(this.directory, JSON.stringify(next), (temporary) => rename(temporary, this.path(claim.claimKey)));
    return next;
  }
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
