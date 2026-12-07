import { link, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { approvalPreview, APPROVAL_POLICY, type ApprovalPreview } from "../../shared/approval";
import { workerRoot } from "../poller";
import { sha256 } from "../recommend/canonical";
import { StateStore } from "../state";
import type { Candidate } from "./candidate";
import { canonicalV1, payloadHashOf, sha256Text, wireBodyOf } from "./payload";
import { TombstoneStore } from "./tombstone";

/** A profile's approval directory under plugin-data. */
export function approvalRoot(handle: string): string {
  return join(workerRoot(), "approval", sha256(handle));
}

/** The approval a job's candidates belong to; one per profile and job, stable across revisions. */
export function approvalIdOf(handle: string, jobId: string): string {
  return sha256(`${handle}\u0000${jobId}`).slice(0, 32);
}

/**
 * One stored candidate revision. It is written once and never changed; only the retention cleanup
 * (#79) removes it, with the rest of its job's revisions, once a tombstone holds their hashes.
 */
export interface CandidateRecord {
  schema: typeof APPROVAL_POLICY.version;
  approvalId: string;
  revision: number;
  payloadHash: string;
  preparedAt: string;
  content: Record<string, unknown>;
  /** The exact request body string the payload hash binds through its body hash. */
  wireBody: string;
  /** SHA-256 of the raw job GET body this revision was built from; outside the payload hash. */
  jobRawSha256: string;
  preview: ApprovalPreview;
}

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const REVISION = /^(\d+)\.json$/;

/** How long a job's candidate lock is waited for: 50 tries, 20 ms apart, like the ledger lock. */
const JOB_LOCK_RETRIES = 50;
const JOB_LOCK_RETRY_MS = 20;

/**
 * Runs `action` under the exclusive lock of one job's candidates (PR #80, F2/F1), keyed by the job's
 * candidate key (`sha256(jobId)`). Saving a revision, the retention cleanup of the job or of its
 * tombstone, and a submission's final consume all hold it, so none of them acts on a view of the
 * job's revisions another of them is changing.
 *
 * Lock order: submit lock (job and agent) -> job candidate lock -> ledger lock. A holder of this lock
 * may take the ledger lock; nothing that holds the ledger lock takes this one. The lock is not
 * re-entrant: code under it never calls `save`. A lock still busy after the wait throws EEXIST.
 */
export async function withJobLock<T>(root: string, jobKey: string, action: () => Promise<T>): Promise<T> {
  const lock = new StateStore(join(root, "candidate-locks", jobKey));
  for (let attempt = 0; ; attempt += 1) {
    try { return await lock.locked(action); }
    catch (error) {
      if (!isCode(error, "EEXIST") || attempt >= JOB_LOCK_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, JOB_LOCK_RETRY_MS));
    }
  }
}

/**
 * Immutable approval candidate revisions, one directory per job. A revision is a staged file linked
 * to its number, so a concurrent writer that loses the number gets EEXIST and tries the next one;
 * nothing is ever overwritten. A revision whose content no longer hashes to its payload hash is refused.
 */
export class CandidateStore {
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private directory(jobId: string) { return join(this.root, "candidates", sha256(jobId)); }

  /** Runs `action` under the job's candidate lock; see withJobLock for what it orders against. */
  locked<T>(jobId: string, action: () => Promise<T>): Promise<T> { return withJobLock(this.root, sha256(jobId), action); }

  /**
   * The highest revision number a job ever had: the numbers on disk, and the last number a tombstone
   * kept when the cleanup removed earlier revisions. A new revision always goes above it.
   */
  private async floor(jobId: string, last: number | undefined): Promise<number> {
    const tombstone = await new TombstoneStore(this.root).read(sha256(jobId));
    return Math.max(last ?? 0, tombstone?.lastRevision ?? 0);
  }

  /** Every revision number stored for a job, ascending. */
  async revisions(jobId: string): Promise<number[]> {
    const names = await readdir(this.directory(jobId)).catch((error: unknown) => { if (isCode(error, "ENOENT")) return [] as string[]; throw error; });
    return names.flatMap((name) => { const match = REVISION.exec(name); return match ? [Number(match[1])] : []; }).sort((a, b) => a - b);
  }

  async read(jobId: string, revision: number): Promise<CandidateRecord> {
    const record = JSON.parse(await readFile(join(this.directory(jobId), `${revision}.json`), "utf8")) as CandidateRecord;
    const request = record.content.request as { bodySha256?: unknown } | undefined;
    const snapshots = record.content.snapshots as { displaySha256?: unknown } | undefined;
    const matches = () => typeof record.wireBody === "string" && record.wireBody === wireBodyOf(record.content.bid);
    if (record.revision !== revision || record.schema !== APPROVAL_POLICY.version || payloadHashOf(record.content) !== record.payloadHash
      || request?.bodySha256 !== sha256Text(record.wireBody) || !matches()) throw new Error("approval_candidate_mismatch");
    // The preview is bound through the display snapshot hash, so a preview edited on disk is refused too.
    const preview = approvalPreview.parse(record.preview);
    if (snapshots?.displaySha256 !== sha256Text(canonicalV1(preview))) throw new Error("approval_candidate_mismatch");
    return { ...record, preview };
  }

  async latest(jobId: string): Promise<CandidateRecord | null> {
    const revisions = await this.revisions(jobId);
    const last = revisions.at(-1);
    return last === undefined ? null : this.read(jobId, last);
  }

  /**
   * Stores a candidate as the next revision, unless the latest revision already holds the same
   * payload hash: then that revision is returned and nothing is written. The next number follows the
   * highest number on disk or in the job's tombstone; an unreadable tombstone is reported like a
   * damaged revision. A latest revision that cannot be read or verified is reported, never
   * removed or written past, so a damaged file is kept for inspection.
   */
  async save(approvalId: string, jobId: string, candidate: Candidate): Promise<{ ok: true; record: CandidateRecord; created: boolean } | { ok: false; revision: number }> {
    // Under the job's lock, so the cleanup never removes the job between this read and the write.
    return this.locked(jobId, () => this.saveLocked(approvalId, jobId, candidate));
  }

  private async saveLocked(approvalId: string, jobId: string, candidate: Candidate): Promise<{ ok: true; record: CandidateRecord; created: boolean } | { ok: false; revision: number }> {
    const directory = this.directory(jobId);
    for (;;) {
      const last = (await this.revisions(jobId)).at(-1);
      let latest: CandidateRecord | null = null;
      if (last !== undefined) {
        try { latest = await this.read(jobId, last); }
        catch { return { ok: false, revision: last }; }
      }
      if (latest && latest.payloadHash === candidate.payloadHash) return { ok: true, record: latest, created: false };
      let floor: number;
      try { floor = await this.floor(jobId, last); }
      catch { return { ok: false, revision: last ?? 0 }; }
      const record: CandidateRecord = {
        schema: APPROVAL_POLICY.version, approvalId, revision: floor + 1, payloadHash: candidate.payloadHash,
        preparedAt: this.now().toISOString(), content: candidate.content, wireBody: candidate.wireBody, jobRawSha256: candidate.jobRawSha256,
        preview: candidate.preview,
      };
      if (await this.place(directory, record)) return { ok: true, record, created: true };
    }
  }

  /** Links a staged copy to the revision's name; false when another writer took that number first. */
  private async place(directory: string, record: CandidateRecord): Promise<boolean> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.tmp-${randomUUID()}`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(record)); await file.sync(); } finally { await file.close(); }
      try { await link(temporary, join(directory, `${record.revision}.json`)); }
      catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
      const handle = await open(directory, "r");
      try { await handle.sync(); } finally { await handle.close(); }
      return true;
    } finally { await rm(temporary, { force: true }); }
  }
}
