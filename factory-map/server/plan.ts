import { homedir } from "node:os";
import { join } from "node:path";
import { commandRunner, describeFailure, type RunScript, type ScriptOutput } from "./command";
import { PLAN_SCHEMA, type PlanResult, planSchema } from "../shared/contracts";

const RUN_TIMEOUT_MS = 60_000;
export { MAX_ERROR_CHARS } from "./command";
export type { RunScript, ScriptOutput } from "./command";

export type LoadPlanDeps = {
  run?: RunScript;
  script?: string;
  now?: () => Date;
};

/** paseo-host's sync checkout, the one the installer itself links from. */
export function planScriptPath(home: string = homedir()): string {
  return join(home, ".local/share/paseo-host/agents/harness/install_plan.py");
}

/**
 * Runs the installer's plan and returns it validated, or the reason it could not be shown.
 *
 * Read-only by construction: this module only starts a process. The response carries the fields
 * `planSchema` declares and nothing else, so neither unknown plan keys nor raw stdout reach the
 * client; on failure it carries stderr, which the plan script keeps free of file contents.
 */
export async function loadPlan(deps: LoadPlanDeps = {}): Promise<PlanResult> {
  const run = deps.run ?? commandRunner(RUN_TIMEOUT_MS);
  const script = deps.script ?? planScriptPath();
  const ranAt = (deps.now ?? (() => new Date()))().toISOString();

  let output: ScriptOutput;
  try {
    output = await run("python3", [script, "--json"]);
  } catch (error) {
    return { status: "error", ranAt, ...describeFailure("install_plan.py", error) };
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
