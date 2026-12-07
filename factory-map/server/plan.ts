import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import { PLAN_SCHEMA, type PlanResult, planSchema } from "../shared/contracts";

const RUN_TIMEOUT_MS = 60_000;
/** The longest error text passed to the screen; stderr past this is cut from the front. */
export const MAX_ERROR_CHARS = 2_000;

export type ScriptOutput = { stdout: string; stderr: string };
export type RunScript = (command: string, args: string[]) => Promise<ScriptOutput>;

export type LoadPlanDeps = {
  run?: RunScript;
  script?: string;
  now?: () => Date;
};

/** paseo-host's sync checkout, the one the installer itself links from. */
export function planScriptPath(home: string = homedir()): string {
  return join(home, ".local/share/paseo-host/agents/harness/install_plan.py");
}

/** The daemon may be started by launchd with a bare PATH that has no Homebrew python3. */
function commandEnv(): NodeJS.ProcessEnv {
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), process.env.PATH ?? ""]
    .filter(Boolean)
    .join(":");
  return { ...process.env, PATH: path };
}

const defaultRun: RunScript = (command, args) =>
  execCommand(command, args, { env: commandEnv(), timeout: RUN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_ERROR_CHARS ? `…${trimmed.slice(-MAX_ERROR_CHARS)}` : trimmed;
}

type ExecFailure = { code?: unknown; signal?: unknown; stderr?: unknown; message?: unknown };

/** Turns an execFile rejection into the text the screen shows: what failed, then stderr as printed. */
function describeFailure(error: unknown): { kind: "spawn" | "exit"; message: string } {
  const failure = (typeof error === "object" && error !== null ? error : {}) as ExecFailure;
  const message = typeof failure.message === "string" ? failure.message.split("\n")[0] ?? "" : String(error);
  // A string code (ENOENT, EACCES, ...) means the process never ran; a number is its exit status.
  if (typeof failure.code === "string") return { kind: "spawn", message: tail(message) };
  const status = typeof failure.code === "number" ? `exit ${failure.code}` : `signal ${String(failure.signal ?? "-")}`;
  const stderr = typeof failure.stderr === "string" ? tail(failure.stderr) : "";
  return { kind: "exit", message: stderr ? `install_plan.py ${status}\n${stderr}` : `install_plan.py ${status}: ${tail(message)}` };
}

/**
 * Runs the installer's plan and returns it validated, or the reason it could not be shown.
 *
 * Read-only by construction: this module only starts a process. The response carries the fields
 * `planSchema` declares and nothing else, so neither unknown plan keys nor raw stdout reach the
 * client; on failure it carries stderr, which the plan script keeps free of file contents.
 */
export async function loadPlan(deps: LoadPlanDeps = {}): Promise<PlanResult> {
  const run = deps.run ?? defaultRun;
  const script = deps.script ?? planScriptPath();
  const ranAt = (deps.now ?? (() => new Date()))().toISOString();

  let output: ScriptOutput;
  try {
    output = await run("python3", [script, "--json"]);
  } catch (error) {
    return { status: "error", ranAt, ...describeFailure(error) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(output.stdout);
  } catch {
    // The parser's message quotes the input, so only the size is reported.
    return { status: "error", ranAt, kind: "json", message: `install_plan.py 출력이 JSON이 아닙니다 (${output.stdout.length}자)` };
  }

  const declared = typeof parsed === "object" && parsed !== null ? (parsed as { schema?: unknown }).schema : undefined;
  if (declared !== PLAN_SCHEMA) {
    const got = typeof declared === "string" ? `"${declared.slice(0, 100)}"` : typeof declared;
    return { status: "error", ranAt, kind: "schema", message: `schema 불일치: ${got} (기대값 "${PLAN_SCHEMA}")` };
  }

  const checked = planSchema.safeParse(parsed);
  if (!checked.success) {
    const issues = checked.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    return { status: "error", ranAt, kind: "schema", message: `${PLAN_SCHEMA} 형식 오류\n${issues}` };
  }
  return { status: "ok", ranAt, plan: checked.data };
}
