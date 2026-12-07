import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { PlannedAction } from "../shared/contracts";
import { commandEnv } from "./paths";

export const RESUME_PROMPT =
  "사용량 한도가 풀렸습니다. 중단된 작업을 처음 받은 지시대로 이어서 끝까지 진행하세요.";

export type RunCommand = (args: string[]) => Promise<void>;

const paseoCli: RunCommand = async (args) => {
  await execCommand("paseo", args, { env: commandEnv(), timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
};

/** The CLI call run.sh made for each action, in the same order. */
export function commandFor(action: PlannedAction): string[] {
  switch (action.action) {
    case "archive":
      return ["archive", action.id, "--json"];
    case "archive-workspace":
      return ["workspace", "archive", action.id, "--json"];
    case "resume":
      return ["send", action.id, "--no-wait", "--prompt", RESUME_PROMPT];
  }
}

async function recordResume(statePath: string, id: string, now: Date) {
  const state = await readFile(statePath, "utf8")
    .then((text) => JSON.parse(text) as Record<string, { attempts?: number; lastResumeAt?: string }>)
    .catch(() => ({}) as Record<string, { attempts?: number; lastResumeAt?: string }>);
  const entry = state[id] ?? { attempts: 0 };
  state[id] = { ...entry, attempts: (entry.attempts ?? 0) + 1, lastResumeAt: now.toISOString() };
  const tmp = `${statePath}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, statePath);
}

/** Archives and resumes for real. Each failure is recorded and the rest still run. */
export async function executeActions(
  actions: readonly PlannedAction[],
  options: { stateDir: string; run?: RunCommand; now?: () => Date },
): Promise<(PlannedAction & { ok: boolean })[]> {
  const run = options.run ?? paseoCli;
  const now = options.now ?? (() => new Date());
  await mkdir(options.stateDir, { recursive: true });
  const results: (PlannedAction & { ok: boolean })[] = [];
  for (const action of actions) {
    let ok = true;
    try {
      await run(commandFor(action));
      if (action.action === "resume") await recordResume(join(options.stateDir, "resume-state.json"), action.id, now());
    } catch (error) {
      ok = false;
      console.error(`[session-cleanup] ${action.action} ${action.id} failed: ${String(error)}`);
    }
    results.push({ ...action, ok });
  }
  return results;
}

/** The Markdown report run.sh used to leave beside its lock, for one executed run. */
export function renderReport(when: Date, results: readonly (PlannedAction & { ok: boolean })[]): string {
  const kst = new Date(when.getTime() + 9 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");
  const line = (a: PlannedAction) =>
    `- ${a.action === "archive-workspace" ? "workspace " : ""}${a.id.slice(0, 8)} ${a.name} [${a.reason}]`;
  const done = results.filter((a) => a.ok && a.action !== "resume");
  const resumed = results.filter((a) => a.ok && a.action === "resume");
  const failed = results.filter((a) => !a.ok);
  const list = (items: typeof results) => (items.length ? items.map(line).join("\n") : "- 없음");
  return [
    `# 봇 세션 정리 ${kst} KST (session-cleanup 플러그인)`,
    "",
    `- 아카이브 ${done.length} 건, 재개 ${resumed.length} 건, 실패 ${failed.length} 건`,
    "",
    "## 아카이브",
    list(done),
    "",
    "## 재개 (사용량 한도 해제 후)",
    list(resumed),
    "",
    "## 실패",
    list(failed),
    "",
  ].join("\n");
}
