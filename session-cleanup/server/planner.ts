import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { z } from "zod";
import { actionSchema, resultSchema } from "../shared/contracts";
import type { CleanupSettings } from "../shared/settings";
import { commandEnv, dataDir, legacyStateDir } from "./paths";
import { PLAN_SOURCE } from "./plan-source";

const PLAN_TIMEOUT_MS = 15 * 60_000;

/** What `CLEANUP_EXPLAIN=1 python3 plan.py` prints. */
export const explainSchema = z.object({
  generatedAt: z.string(),
  selfId: z.string().nullable(),
  thresholds: z.object({
    aiIdleMinutes: z.number().nullable(),
    pinTtlHours: z.number().nullable(),
    resume: z.boolean(),
    aiErrorHours: z.number().nullable(),
  }),
  actions: z.array(actionSchema),
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      workspaceId: z.string().nullable(),
      status: z.string().nullable(),
      result: resultSchema,
      reason: z.string(),
      hours: z.number().nullable(),
    }),
  ),
  workspaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      project: z.string(),
      parentWorkspaceId: z.string().nullable(),
      kind: z.string().nullable(),
      pinned: z.boolean(),
      background: z.boolean(),
      result: resultSchema,
      reason: z.string(),
      hours: z.number().nullable(),
    }),
  ),
});
export type Explain = z.infer<typeof explainSchema>;

/** The planner's environment for these settings. Unset variables keep plan.py's defaults. */
export function plannerEnv(settings: CleanupSettings): Record<string, string | undefined> {
  return {
    CLEANUP_POLICY: settings.pinTtlEnabled ? "pin-ttl" : undefined,
    // Rule 5 (origin-based empty workspaces) stays off, as in production.
    CLEANUP_WORKSPACES: undefined,
    CLEANUP_PIN_TTL_HOURS: String(settings.pinTtlHours),
    CLEANUP_AI_IDLE: settings.aiIdleEnabled ? "1" : "0",
    CLEANUP_AI_IDLE_MINUTES: String(settings.aiIdleMinutes),
    CLEANUP_AI_ERROR: settings.aiErrorEnabled ? "1" : "0",
    CLEANUP_AI_ERROR_HOURS: String(settings.aiErrorHours),
    CLEANUP_RESUME: settings.resumeEnabled ? "1" : "0",
    CLEANUP_RESUME_STATE: join(legacyStateDir(), "resume-state.json"),
    CLEANUP_EXPLAIN: "1",
  };
}

async function planScript(): Promise<string> {
  const dir = dataDir();
  const path = join(dir, "plan.py");
  const current = await readFile(path, "utf8").catch(() => null);
  if (current !== PLAN_SOURCE) {
    await mkdir(dir, { recursive: true });
    await writeFile(path, PLAN_SOURCE);
  }
  return path;
}

/** Runs the vendored plan.py on the live agent list. Read-only: it never archives anything. */
export async function runPlanner(settings: CleanupSettings): Promise<Explain> {
  const env = commandEnv(plannerEnv(settings));
  const { stdout: agents } = await execCommand("paseo", ["ls", "-g", "--background", "--json"], {
    env,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const script = await planScript();
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawnProcess("python3", ["-I", script], { stdio: "pipe", env });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      void terminateProcess(child, "SIGTERM").catch(() => undefined);
      reject(new Error("plan.py timed out"));
    }, PLAN_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`plan.py exited ${code}: ${err.trim().slice(-500)}`));
    });
    child.stdin.end(agents);
  });
  return explainSchema.parse(JSON.parse(output));
}
