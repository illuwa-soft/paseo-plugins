import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { RETENTION_POLICY } from "../../shared/audit";
import { attemptStates } from "../../shared/submission";
import { replaceAtomically } from "../durable";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const iso = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "iso_time");

/**
 * What stays of a job's approval evidence once its candidates are removed (#79): hashes, states and
 * times only. It holds no proposal, request body, title, description or identity, and the ledger
 * itself is kept as it is. `lastRevision` keeps later candidates of the job numbered after the
 * removed ones, so an approval of a removed revision can never match a new one.
 */
export const tombstoneSchema = z.object({
  schema: z.literal("near-market.approval-tombstone.v1"),
  policyVersion: z.string(),
  approvalId: z.string().regex(/^[0-9a-f]{32}$/),
  /** The latest time recorded for the job: a candidate, an approval or its expiry, or an attempt event. */
  settledAt: iso,
  /** settledAt plus 90 days: when the evidence became removable. */
  tombstonedAt: iso,
  /** tombstonedAt plus 365 days: when this tombstone is removed. */
  removeAfter: iso,
  lastRevision: z.number().int().min(0),
  revisions: z.array(z.object({
    revision: z.number().int().min(1),
    payloadHash: hex64,
    preparedAt: iso,
    bodySha256: hex64,
    displaySha256: hex64,
    jobRawSha256: z.string(),
  }).strict()),
  approvals: z.array(z.object({ eventId: z.string(), revision: z.number().int().min(1), payloadHash: hex64, approvedAt: iso, expiresAt: iso }).strict()),
  attempts: z.array(z.object({ attemptId: z.string(), state: z.enum(attemptStates), at: iso }).strict()),
  claimKeys: z.array(hex64),
}).strict();
export type Tombstone = z.infer<typeof tombstoneSchema>;

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

/** The times a tombstone's job settled, was tombstoned and will lose its tombstone. */
export function tombstoneTimes(settledAt: number): Pick<Tombstone, "settledAt" | "tombstonedAt" | "removeAfter"> {
  const tombstonedAt = settledAt + RETENTION_POLICY.evidenceMs;
  return {
    settledAt: new Date(settledAt).toISOString(),
    tombstonedAt: new Date(tombstonedAt).toISOString(),
    removeAfter: new Date(tombstonedAt + RETENTION_POLICY.tombstoneMs).toISOString(),
  };
}

/** Tombstones of one profile's approval directory, one file per job named by the job's candidate key. */
export class TombstoneStore {
  constructor(readonly root: string) {}
  get directory(): string { return join(this.root, "tombstones"); }
  path(jobKey: string): string { return join(this.directory, `${jobKey}.json`); }

  /** The tombstone of a job, or null when it has none. A damaged file throws. */
  async read(jobKey: string): Promise<Tombstone | null> {
    let raw: string;
    try { raw = await readFile(this.path(jobKey), "utf8"); }
    catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
    return tombstoneSchema.parse(JSON.parse(raw));
  }

  /** Writes a tombstone as a synced staged file renamed into place, then syncs the directory. */
  async write(jobKey: string, tombstone: Tombstone): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    // Retention removes crash leftovers by the `.tombstone-` prefix, so the staged name keeps it.
    await replaceAtomically(this.directory, this.path(jobKey), JSON.stringify(tombstoneSchema.parse(tombstone)), {
      staged: { prefix: ".tombstone-", suffix: ".tmp" }, syncDirectory: true,
    });
  }
}
