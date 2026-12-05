import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const rowSchema = z.object({
  phase: z.enum(["intent", "created", "active", "submitting", "submitted", "uncertain", "blocked"]),
  agentId: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number(),
  markdown: z.string().optional(),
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
  // Webhook delivery ids already handled; delivery.ts keeps it bounded.
  deliveries: z.array(deliverySchema).optional(),
});
export type Row = z.infer<typeof rowSchema>;
export type State = z.infer<typeof schema>;
export type DeliveryRecord = z.infer<typeof deliverySchema>;

export class StateStore {
  constructor(readonly root: string) {}

  async locked<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = join(this.root, "state.lock");
    // A crashed owner's lock deliberately needs operator recovery, never a timed takeover.
    await mkdir(lock, { mode: 0o700 });
    try { return await action(); } finally { await rm(lock, { recursive: true }); }
  }

  async read(account: string): Promise<State> {
    let raw: string;
    try { raw = await readFile(join(this.root, "state.json"), "utf8"); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, account, rows: {} };
      throw error;
    }
    const state = schema.parse(JSON.parse(raw));
    if (state.account !== account) throw new Error("account_changed");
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
