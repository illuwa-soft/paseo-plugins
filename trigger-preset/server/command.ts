import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";

const MAX_ERROR_CHARS = 2_000;

/** Runs a program and resolves to its stdout. */
export type Run = (command: string, args: string[], cwd?: string) => Promise<string>;

/** The daemon may be started by launchd with a bare PATH that has no Homebrew python3 or paseo. */
function commandEnv(): NodeJS.ProcessEnv {
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), process.env.PATH ?? ""]
    .filter(Boolean)
    .join(":");
  return { ...process.env, PATH: path };
}

export function commandRunner(timeoutMs: number): Run {
  return async (command, args, cwd) => {
    const { stdout } = await execCommand(command, args, {
      env: commandEnv(),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      ...(cwd === undefined ? {} : { cwd }),
    });
    return stdout;
  };
}

type ExecFailure = { code?: unknown; stderr?: unknown; stdout?: unknown; message?: unknown };

/** What a failed command said, for the screen. `paseo --json` prints its errors on stdout. */
export function describeError(error: unknown): string {
  const failure = (typeof error === "object" && error !== null ? error : {}) as ExecFailure;
  const said = [failure.stderr, failure.stdout, failure.message, String(error)]
    .find((text): text is string => typeof text === "string" && text.trim() !== "") ?? "";
  const trimmed = said.trim();
  return trimmed.length > MAX_ERROR_CHARS ? `…${trimmed.slice(-MAX_ERROR_CHARS)}` : trimmed;
}
