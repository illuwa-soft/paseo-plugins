import { open, readdir, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { RETENTION_POLICY, type RetentionSkip, type RetentionSummary } from "../../shared/audit";
import { RECOMMENDATION_POLICY } from "../../shared/recommendation";
import { unresolvedStates, type AttemptState } from "../../shared/submission";
import { ApprovalLedger, LedgerCorrupt, type ConsumeEvent, type LedgerEvent } from "../approval/ledger";
import { ledgerRoot } from "../approval/service";
import { approvalRoot, CandidateStore, withJobLock } from "../approval/store";
import { TombstoneStore, tombstoneTimes, type Tombstone } from "../approval/tombstone";
import { sha256 } from "../recommend/canonical";
import { recommendationRoot, RunStore } from "../recommend/store";
import { ClaimStore, researchRoot, type Claim } from "../research/store";
import { attemptStateOf } from "./project";

/** Where each part of a profile's data lives; tests point these at a temporary directory. */
export interface RetentionRoots {
  approval(handle: string): string;
  research(handle: string): string;
  recommendations(handle: string): string;
}
export const defaultRetentionRoots: RetentionRoots = { approval: approvalRoot, research: researchRoot, recommendations: recommendationRoot };

/**
 * Test seams for an interrupted cleanup: `afterTombstone` runs once a job's tombstone is written and
 * synced, before its candidates are moved aside; `afterTrash` once they are moved aside, before they
 * are deleted; `afterClaim` once a research claim file is removed, before the rest of its material.
 */
export interface RetentionHooks {
  afterTombstone?(jobKey: string): Promise<void>;
  afterTrash?(jobKey: string): Promise<void>;
  afterClaim?(claimKey: string): Promise<void>;
}

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const HEX64 = /^[0-9a-f]{64}$/;
const REVISION = /^(\d+)\.json$/;
const TRASH = /^\.trash-/;

async function entries(directory: string): Promise<string[]> {
  try { return await readdir(directory); }
  catch (error) { if (isCode(error, "ENOENT")) return []; throw error; }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** A path's modification time, or null when it is gone. */
async function modifiedAt(path: string): Promise<number | null> {
  try { return (await stat(path)).mtimeMs; }
  catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
}

const latestTime = (times: Array<string | null | undefined>) => Math.max(...times.map((time) => (time ? Date.parse(time) : Number.NaN)).filter(Number.isFinite));

/**
 * Removes a directory in two steps: it is renamed to a `.trash-` name beside it and the parent is
 * synced, then the renamed copy is deleted. A crash between them leaves a trash directory that the
 * next pass deletes; it never leaves a job half removed under its own name.
 */
async function removeDirectory(parent: string, name: string, after?: () => Promise<void>): Promise<void> {
  const trash = join(parent, `.trash-${randomUUID()}`);
  await rename(join(parent, name), trash);
  await syncDirectory(parent);
  await after?.();
  await rm(trash, { recursive: true, force: true });
}

/** The raw fields of a stored revision the cleanup needs; it reads them without changing the file. */
interface RevisionFacts { revision: number; preparedAt: string | null; claimKey: string | null }

async function revisionFacts(directory: string): Promise<RevisionFacts[]> {
  const names = (await entries(directory)).filter((name) => REVISION.test(name));
  return Promise.all(names.map(async (name) => {
    const record = JSON.parse(await readFile(join(directory, name), "utf8")) as { preparedAt?: unknown; preview?: { research?: { claimKey?: unknown } } };
    const claimKey = record.preview?.research?.claimKey;
    return {
      revision: Number(REVISION.exec(name)![1]),
      preparedAt: typeof record.preparedAt === "string" ? record.preparedAt : null,
      claimKey: typeof claimKey === "string" && HEX64.test(claimKey) ? claimKey : null,
    };
  }));
}

/** A job's ledger events, keyed the same way as its candidate directory. */
interface JobEvents { approvals: Extract<LedgerEvent, { kind: "approval" }>[]; consumes: ConsumeEvent[]; outcomes: Extract<LedgerEvent, { kind: "outcome" }>[] }

function eventsByJob(events: LedgerEvent[]): Map<string, JobEvents> {
  const jobs = new Map<string, JobEvents>();
  const jobOf = (jobId: string) => {
    const key = sha256(jobId);
    let job = jobs.get(key);
    if (!job) jobs.set(key, job = { approvals: [], consumes: [], outcomes: [] });
    return job;
  };
  const consumes = new Map<string, ConsumeEvent>();
  for (const event of events) {
    if (event.kind === "approval") jobOf(event.jobId).approvals.push(event);
    else if (event.kind === "consume") { consumes.set(event.attemptId, event); jobOf(event.jobId).consumes.push(event); }
  }
  for (const event of events) {
    if (event.kind !== "outcome") continue;
    const consume = consumes.get(event.attemptId);
    if (consume) jobOf(consume.jobId).outcomes.push(event);
  }
  return jobs;
}

interface ApprovalPass { unapprovedRemoved: number; tombstoned: number; tombstonesRemoved: number; lockedKept: number; protectedClaims: Set<string>; skipped: Set<RetentionSkip>; complete: boolean }

/**
 * The approval part of a profile's cleanup. Each job and each tombstone is decided and acted on under
 * its own hold of the job's candidate lock and, inside it, the ledger lock, re-reading the revisions
 * and the ledger each time, and appends nothing: no revision of that job can be saved and no approval
 * or attempt of it recorded while it decides (PR #80, F2), and both locks are released between items
 * so another writer (an outcome after a POST, #87) never waits for a whole profile. The order is the
 * one withJobLock documents. The ledger is only read: no event is ever removed or changed, so a
 * consumed approval stays consumed and a locked job stays locked.
 */
async function retainApprovals(root: string, now: number, hooks: RetentionHooks): Promise<ApprovalPass> {
  const pass: ApprovalPass = { unapprovedRemoved: 0, tombstoned: 0, tombstonesRemoved: 0, lockedKept: 0, protectedClaims: new Set(), skipped: new Set(), complete: true };
  const candidatesDirectory = join(root, "candidates");
  const tombstones = new TombstoneStore(root);
  const jobKeys = await entries(candidatesDirectory);
  const tombstoneNames = await entries(tombstones.directory);
  if (jobKeys.length === 0 && tombstoneNames.length === 0) return pass;

  const ledger = new ApprovalLedger(ledgerRoot(root));
  /** One step under the ledger lock; it appends nothing. */
  const step = (action: (events: LedgerEvent[]) => Promise<void>) => ledger.transact(async (events) => { await action(events); return { event: null, value: undefined }; });
  /** One step of one job: its candidate lock, then the ledger lock, so a save cannot land in between. */
  const jobStep = (jobKey: string, action: (events: LedgerEvent[]) => Promise<void>) => withJobLock(root, jobKey, () => step(action));
  try {
    for (const name of jobKeys) {
      // A trash directory is what an interrupted pass had already moved aside.
      if (TRASH.test(name)) { await step(() => rm(join(candidatesDirectory, name), { recursive: true, force: true })); continue; }
      if (!HEX64.test(name)) continue;
      await jobStep(name, (events) => retainJob(name, eventsByJob(events).get(name) ?? { approvals: [], consumes: [], outcomes: [] }));
    }
    for (const name of tombstoneNames) {
      if (name.startsWith(".tombstone-")) { await step(() => rm(join(tombstones.directory, name), { force: true })); continue; }
      if (!name.endsWith(".json")) continue;
      // A save reads the tombstone for its next number, so the tombstone goes under the job's lock too.
      await jobStep(name.slice(0, -5), async () => {
        let tombstone: Tombstone | null;
        try { tombstone = await tombstones.read(name.slice(0, -5)); }
        catch { pass.skipped.add("tombstone_unreadable"); return; }
        if (tombstone && now >= Date.parse(tombstone.removeAfter)) {
          await unlink(tombstones.path(name.slice(0, -5)));
          await syncDirectory(tombstones.directory);
          pass.tombstonesRemoved += 1;
        }
      });
    }
  } catch (error) {
    // A damaged ledger is left as it is, and so is everything it would have to be read for.
    if (!(error instanceof LedgerCorrupt)) throw error;
    pass.complete = false;
    pass.skipped.add("ledger_corrupt");
  }
  return pass;

  async function retainJob(jobKey: string, job: JobEvents): Promise<void> {
    const directory = join(candidatesDirectory, jobKey);
    let facts: RevisionFacts[];
    try { facts = await revisionFacts(directory); }
    catch { pass.skipped.add("candidate_unreadable"); pass.complete = false; return; }
    const keep = () => { for (const fact of facts) if (fact.claimKey) pass.protectedClaims.add(fact.claimKey); };
    if (facts.length === 0) return;

    const states = new Map<string, AttemptState>();
    for (const consume of job.consumes) states.set(consume.attemptId, attemptStateOf(job.outcomes, consume.attemptId));
    // An attempt that keeps the job locked keeps everything: its candidate is what a restart re-reads.
    if ([...states.values()].some((state) => unresolvedStates.includes(state))) { pass.lockedKept += 1; keep(); return; }

    const preparedAt = latestTime(facts.map((fact) => fact.preparedAt));
    if (job.approvals.length === 0) {
      // A candidate without a time is kept: its age cannot be told.
      if (!Number.isFinite(preparedAt) || now < preparedAt + RETENTION_POLICY.unapprovedMs) { keep(); return; }
      await removeDirectory(candidatesDirectory, jobKey, () => hooks.afterTrash?.(jobKey) ?? Promise.resolve());
      pass.unapprovedRemoved += 1;
      return;
    }

    const settledAt = latestTime([
      ...facts.map((fact) => fact.preparedAt),
      ...job.approvals.flatMap((event) => [event.approvedAt, event.expiresAt]),
      ...job.consumes.map((event) => event.at),
      ...job.outcomes.map((event) => event.at),
    ]);
    if (!Number.isFinite(settledAt) || now < settledAt + RETENTION_POLICY.evidenceMs) { keep(); return; }

    // Every revision is read through the store, so only verified hashes go into the tombstone.
    const store = new CandidateStore(root);
    const jobId = job.approvals[0]!.jobId;
    let revisions: Tombstone["revisions"];
    let previous: Tombstone | null;
    try {
      previous = await tombstones.read(jobKey);
      revisions = await Promise.all(facts.map(async ({ revision }) => {
        const record = await store.read(jobId, revision);
        const content = record.content as { request: { bodySha256: string }; snapshots: { displaySha256: string } };
        return { revision, payloadHash: record.payloadHash, preparedAt: record.preparedAt, bodySha256: content.request.bodySha256, displaySha256: content.snapshots.displaySha256, jobRawSha256: record.jobRawSha256 };
      }));
    } catch { pass.skipped.add("candidate_unreadable"); pass.complete = false; keep(); return; }

    const merged = new Map((previous?.revisions ?? []).map((entry) => [entry.revision, entry]));
    for (const entry of revisions) merged.set(entry.revision, entry);
    const tombstone: Tombstone = {
      schema: "near-market.approval-tombstone.v1",
      policyVersion: RETENTION_POLICY.version,
      approvalId: job.approvals[0]!.approvalId,
      ...tombstoneTimes(settledAt),
      lastRevision: Math.max(previous?.lastRevision ?? 0, ...facts.map((fact) => fact.revision)),
      revisions: [...merged.values()].sort((a, b) => a.revision - b.revision),
      approvals: job.approvals.map((event) => ({ eventId: event.eventId, revision: event.revision, payloadHash: event.payloadHash, approvedAt: event.approvedAt, expiresAt: event.expiresAt })),
      attempts: job.consumes.map((consume) => {
        const last = job.outcomes.filter((outcome) => outcome.attemptId === consume.attemptId).at(-1);
        return { attemptId: consume.attemptId, state: last?.state ?? "submitting", at: last?.at ?? consume.at };
      }),
      claimKeys: [...new Set([...(previous?.claimKeys ?? []), ...facts.flatMap((fact) => (fact.claimKey ? [fact.claimKey] : []))])].sort(),
    };
    await tombstones.write(jobKey, tombstone);
    await hooks.afterTombstone?.(jobKey);
    // Defensive: the job lock keeps a save out, but a revision found here is kept with the rest of the job.
    const stored = (await entries(directory)).filter((name) => REVISION.test(name)).length;
    if (stored !== facts.length) { keep(); return; }
    await removeDirectory(candidatesDirectory, jobKey, () => hooks.afterTrash?.(jobKey) ?? Promise.resolve());
    pass.tombstoned += 1;
  }
}

interface ResearchPass { removed: number; skipped: Set<RetentionSkip> }

/** The last time recorded on a claim: its creation, last update, current or any earlier attempt. */
function claimActivity(claim: Claim): number {
  return latestTime([claim.createdAt, claim.updatedAt, claim.attemptStartedAt, ...claim.previous.map((attempt) => attempt.endedAt)]);
}

/**
 * The research part: a claim that no kept approval candidate refers to is removed 30 days after its
 * last recorded activity, with its attempt markers, registered results, refusals, returned files and
 * any bundle no remaining claim uses. The claim file goes first, so an interrupted removal leaves only
 * material without a claim, which a later pass removes once it is 30 days old.
 */
async function retainResearch(root: string, now: number, protectedClaims: Set<string>, hooks: RetentionHooks): Promise<ResearchPass> {
  const pass: ResearchPass = { removed: 0, skipped: new Set() };
  const claimsDirectory = join(root, "claims");
  const store = new ClaimStore(root);
  const kept = new Set<string>(protectedClaims);
  const bundlesInUse = new Set<string>();
  const removed = new Set<string>();
  let bundlesKnown = true;
  const claimNames = await entries(claimsDirectory);

  for (const name of claimNames) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const claimKey = name.slice(0, -5);
    let claim: Claim | null;
    try { claim = await store.read(claimKey); }
    catch { pass.skipped.add("claim_unreadable"); kept.add(claimKey); bundlesKnown = false; continue; }
    if (!claim) continue;
    const activity = claimActivity(claim);
    if (protectedClaims.has(claimKey) || !Number.isFinite(activity) || now < activity + RETENTION_POLICY.unapprovedMs) {
      kept.add(claimKey);
      bundlesInUse.add(claim.bundleHash);
      continue;
    }
    await unlink(join(claimsDirectory, name));
    await syncDirectory(claimsDirectory);
    removed.add(claimKey);
    await hooks.afterClaim?.(claimKey);
    pass.removed += 1;
  }

  // What is left of a claim that no longer exists: removed at once when this pass removed the claim,
  // otherwise (an interrupted pass, or material written without a claim) once it is 30 days old.
  const present = new Set((await entries(claimsDirectory)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)));
  const leftover = async (claimKey: string, path: string) => {
    if (kept.has(claimKey) || present.has(claimKey)) return false;
    if (removed.has(claimKey)) return true;
    const modified = await modifiedAt(path);
    return modified !== null && now >= modified + RETENTION_POLICY.unapprovedMs;
  };
  for (const name of await entries(claimsDirectory)) {
    const marker = /^([0-9a-f]{64})\.attempt-\d+\.lock$/.exec(name);
    if (marker && await leftover(marker[1]!, join(claimsDirectory, name))) await rm(join(claimsDirectory, name), { force: true });
  }
  for (const part of ["registered", "rejections", "results"]) {
    const directory = join(root, part);
    for (const claimKey of await entries(directory)) {
      if (HEX64.test(claimKey) && await leftover(claimKey, join(directory, claimKey))) await rm(join(directory, claimKey), { recursive: true, force: true });
    }
  }
  // A bundle no remaining claim uses, once it is 30 days old; a younger one may be a start in progress.
  if (bundlesKnown) {
    const directory = join(root, "bundles");
    for (const name of await entries(directory)) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name);
      if (!match || bundlesInUse.has(match[1]!)) continue;
      const modified = await modifiedAt(join(directory, name));
      if (modified !== null && now >= modified + RETENTION_POLICY.unapprovedMs) await rm(join(directory, name), { force: true });
    }
  }
  return pass;
}

/**
 * One cleanup of one profile (#79), by the retention policy. Ages are measured from the times
 * recorded in the data, so the same data and clock give the same result. It never calls the market,
 * never writes or rewrites the approval ledger, and never removes anything of a job an attempt still
 * locks. Whatever it cannot read is left as it is and named in `skipped`.
 */
export async function retainProfile(handle: string, options: { now: Date; roots?: RetentionRoots | undefined; hooks?: RetentionHooks | undefined }): Promise<RetentionSummary> {
  const roots = options.roots ?? defaultRetentionRoots;
  const hooks = options.hooks ?? {};
  const now = options.now.getTime();
  const summary: RetentionSummary = {
    policyVersion: RETENTION_POLICY.version, at: options.now.toISOString(), unapprovedRemoved: 0, tombstoned: 0, tombstonesRemoved: 0,
    researchRemoved: 0, runsRemoved: 0, lockedKept: 0, skipped: [], error: null,
  };
  const skipped = new Set<RetentionSkip>();
  try {
    const approvals = await retainApprovals(roots.approval(handle), now, hooks);
    Object.assign(summary, { unapprovedRemoved: approvals.unapprovedRemoved, tombstoned: approvals.tombstoned, tombstonesRemoved: approvals.tombstonesRemoved, lockedKept: approvals.lockedKept });
    for (const skip of approvals.skipped) skipped.add(skip);
    // Research a kept candidate may refer to is only removed once every candidate could be read.
    if (approvals.complete) {
      const research = await retainResearch(roots.research(handle), now, approvals.protectedClaims, hooks);
      summary.researchRemoved = research.removed;
      for (const skip of research.skipped) skipped.add(skip);
    }
    try { summary.runsRemoved = await new RunStore(roots.recommendations(handle), RECOMMENDATION_POLICY.maxStoredRuns, () => options.now, RETENTION_POLICY.runMs).prune(); }
    catch { skipped.add("runs_failed"); }
  } catch {
    summary.error = "retention_failed";
  }
  summary.skipped = [...skipped].sort();
  return summary;
}

/**
 * Runs the cleanup for every configured profile shortly after the plugin starts and then once a day,
 * one profile at a time. The last summary of each profile is kept in memory for `market.audit`.
 */
export function startRetention(options: { handles(): Promise<string[]> | string[]; now?: () => Date; roots?: RetentionRoots; hooks?: RetentionHooks; firstRunDelayMs?: number; intervalMs?: number }) {
  const now = options.now ?? (() => new Date());
  const summaries = new Map<string, RetentionSummary>();
  let stopped = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function runOnce(): Promise<void> {
    let handles: string[];
    try { handles = await options.handles(); } catch { return; }
    for (const handle of handles) {
      if (stopped) return;
      summaries.set(handle, await retainProfile(handle, { now: now(), roots: options.roots, hooks: options.hooks }));
    }
  }
  function schedule(delay: number): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = runOnce().finally(() => { running = null; schedule(options.intervalMs ?? RETENTION_POLICY.intervalMs); });
    }, delay);
    timer.unref?.();
  }
  schedule(options.firstRunDelayMs ?? RETENTION_POLICY.firstRunDelayMs);

  return {
    last(handle: string): RetentionSummary | null { return summaries.get(handle) ?? null; },
    /** Test seam: one cleanup of every profile, now. */
    async runNow(): Promise<void> { await (running ?? Promise.resolve()); await runOnce(); },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
export type Retention = ReturnType<typeof startRetention>;
