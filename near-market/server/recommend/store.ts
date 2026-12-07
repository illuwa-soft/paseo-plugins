import { link, mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { economicsSnapshot, type EconomicsSnapshot } from "../../shared/economics";
import { partialReasons, RECOMMENDATION_POLICY } from "../../shared/recommendation";
import { workerRoot } from "../poller";
import { sha256 } from "./canonical";
import { RUN_SCHEMA, type BoardRun } from "./collect";

const pageSchema = z.object({
  url: z.string(), query: z.record(z.string(), z.string()), offset: z.number().int(), status: z.number().int().nullable(),
  sha256: z.string().nullable(), body: z.string().nullable(),
  marketError: z.object({ code: z.string().nullable(), requestId: z.string().nullable() }).nullable(), jobs: z.number().int().nullable(), error: z.string().nullable(), fetchedAt: z.string(),
});
const runSchema = z.object({
  schema: z.literal(RUN_SCHEMA), runId: z.string(), startedAt: z.string(), finishedAt: z.string(), caller: z.literal("agent-token"),
  complete: z.boolean(), partialReasons: z.array(z.enum(partialReasons)), contentHash: z.string(),
  policyVersion: z.string(), gateTableVersion: z.string(), costTableVersion: z.string(),
  criteria: z.object({ revision: z.string(), sha256: z.string() }).nullable(), pages: z.array(pageSchema),
  economics: economicsSnapshot.nullable().optional(),
});

/** A stored run: the collected board plus the rate and capacity settings it was stored with (#73). */
export type StoredRun = BoardRun & { economics?: EconomicsSnapshot | null };

/**
 * Recommendation runs for one profile, apart from the assignment state: this directory has no
 * state.lock and nothing here touches StateStore, so a refresh never waits on assignment work.
 */
export function recommendationRoot(handle: string): string {
  return join(workerRoot(), "recommendations", sha256(handle));
}

/** The start time a run file name begins with, as epoch milliseconds; NaN never counts as old. */
function startedAtOf(name: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-/.exec(name);
  return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : Number.POSITIVE_INFINITY;
}

export class RunStore {
  constructor(
    readonly root: string,
    private readonly keep: number = RECOMMENDATION_POLICY.maxStoredRuns,
    private readonly now: () => Date = () => new Date(),
    private readonly maxAgeMs: number = RECOMMENDATION_POLICY.maxRunAgeMs,
  ) {}
  private get runs() { return join(this.root, "runs"); }

  private async names(): Promise<string[]> {
    const entries = await readdir(this.runs).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [] as string[];
      throw error;
    });
    // Names start with the UTC start time, so a lexical sort is chronological.
    return entries.filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort();
  }

  /** Writes a run once. An existing file is never replaced: link fails with EEXIST instead. */
  async save(run: StoredRun): Promise<string> {
    runSchema.parse(run);
    await mkdir(this.runs, { recursive: true, mode: 0o700 });
    const name = `${run.startedAt.replace(/[:.]/g, "-")}-${run.runId}.json`;
    const temporary = join(this.runs, `.run-${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(run)); await file.sync(); } finally { await file.close(); }
      await link(temporary, join(this.runs, name));
      const directory = await open(this.runs, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
    await this.prune();
    return name;
  }

  async latest(): Promise<StoredRun | null> {
    const name = (await this.names()).at(-1);
    return name === undefined ? null : await this.read(name);
  }

  async read(name: string): Promise<StoredRun> {
    return runSchema.parse(JSON.parse(await readFile(join(this.runs, name), "utf8"))) as StoredRun;
  }

  async list(): Promise<string[]> { return this.names(); }

  /**
   * Removes runs past the count cap and runs older than the age limit, always keeping the newest run.
   * It runs after every save and from the daily cleanup (#79); returns how many runs it removed.
   */
  async prune(): Promise<number> {
    const names = await this.names();
    const cutoff = this.now().getTime() - this.maxAgeMs;
    const stale = names.slice(0, -1).filter((name, index) => index < names.length - this.keep || startedAtOf(name) < cutoff);
    await Promise.all(stale.map((name) => rm(join(this.runs, name), { force: true })));
    return stale.length;
  }
}
