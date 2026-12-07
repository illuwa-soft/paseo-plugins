import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ApprovalApproveResult } from "../../shared/approval";
import { recordedKinds, type RecordedKind } from "../../shared/audit";
import type { ResearchResumeResult } from "../../shared/research-status";
import type { ResearchStartResult } from "../../shared/research";
import type { SubmitResult } from "../../shared/submission";
import { workerRoot } from "../poller";
import { sha256 } from "../recommend/canonical";

/** A profile's audit directory under plugin-data: the counts the daemon records itself. */
export function auditRoot(handle: string): string {
  return join(workerRoot(), "audit", sha256(handle));
}

const OBSERVATIONS_FILE = "observations.json";
const schema = z.object({
  schema: z.literal("near-market.observations.v1"),
  since: z.string(),
  updatedAt: z.string(),
  counts: z.object({ error: z.number().int().min(0), stale: z.number().int().min(0), capabilityBlocked: z.number().int().min(0) }).strict(),
}).strict();
export type Observations = z.infer<typeof schema>;

/** Refusals that mean an approval no longer matched what it was given for. */
const STALE_CODES = new Set(["approval_stale", "payload_changed", "credential_changed", "revision_stale", "settings_changed", "myself_changed", "inputs_changed"]);
/** Refusals caused by a failure rather than by a check: a store or a market read that failed. */
const ERROR_CODES = new Set([
  "ledger_corrupt", "ledger_write_failed", "lock_failed", "precheck_failed", "bids_unavailable", "job_unavailable",
  "candidate_store_corrupt", "clock_unknown",
]);

/** What one RPC answer adds to the recorded counts: each kind at most once per answer. */
export function observedKinds(result: SubmitResult | ApprovalApproveResult | ResearchStartResult | ResearchResumeResult): RecordedKind[] {
  if (result.status === "blocked_capability") return ["capabilityBlocked"];
  if (result.status !== "refused" || !("reasons" in result)) return [];
  const codes = result.reasons.map((reason) => reason.code as string);
  const kinds: RecordedKind[] = [];
  if (codes.some((code) => ERROR_CODES.has(code))) kinds.push("error");
  if (codes.some((code) => STALE_CODES.has(code))) kinds.push("stale");
  return kinds;
}

const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

/**
 * The counts the daemon records as it answers, one small file per profile. It holds counts and two
 * times only. Updates in this process are serialized, and each one is a staged file that is synced
 * and renamed over the old one, so a failed write leaves the previous counts as they were.
 */
export class ObservationStore {
  private static queues = new Map<string, Promise<unknown>>();
  constructor(readonly root: string, private readonly now: () => Date = () => new Date()) {}
  private get path() { return join(this.root, OBSERVATIONS_FILE); }

  /** The recorded counts; a missing or damaged file reads as none. */
  async read(): Promise<Observations | null> {
    let raw: string;
    try { raw = await readFile(this.path, "utf8"); }
    catch (error) { if (isCode(error, "ENOENT")) return null; throw error; }
    const parsed = schema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })());
    return parsed.success ? parsed.data : null;
  }

  async add(kinds: readonly RecordedKind[]): Promise<void> {
    if (kinds.length === 0) return;
    const previous = ObservationStore.queues.get(this.path) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const at = this.now().toISOString();
      const current = await this.read().catch(() => null);
      const counts = { ...(current?.counts ?? Object.fromEntries(recordedKinds.map((kind) => [kind, 0])) as Observations["counts"]) };
      for (const kind of kinds) counts[kind] += 1;
      await this.write({ schema: "near-market.observations.v1", since: current?.since ?? at, updatedAt: at, counts });
    });
    ObservationStore.queues.set(this.path, next);
    try { await next; }
    finally { if (ObservationStore.queues.get(this.path) === next) ObservationStore.queues.delete(this.path); }
  }

  private async write(value: Observations): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = join(this.root, `.observations-${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(schema.parse(value))); await file.sync(); } finally { await file.close(); }
      await rename(temporary, this.path);
      const directory = await open(this.root, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}
