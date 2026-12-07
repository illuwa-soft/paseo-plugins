import { homedir } from "node:os";
import { join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";

/** The longest error text passed to the screen; stderr past this is cut from the front. */
export const MAX_ERROR_CHARS = 2_000;

export type ScriptOutput = { stdout: string; stderr: string };
export type RunScript = (command: string, args: string[]) => Promise<ScriptOutput>;

/** The daemon may be started by launchd with a bare PATH that has no Homebrew python3, gh or paseo. */
function commandEnv(): NodeJS.ProcessEnv {
  const path = ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"), process.env.PATH ?? ""]
    .filter(Boolean)
    .join(":");
  return { ...process.env, PATH: path };
}

export function commandRunner(timeoutMs: number): RunScript {
  return (command, args) =>
    execCommand(command, args, { env: commandEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

export function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_ERROR_CHARS ? `…${trimmed.slice(-MAX_ERROR_CHARS)}` : trimmed;
}

type ExecFailure = { code?: unknown; signal?: unknown; stderr?: unknown; message?: unknown };

/**
 * Turns an execFile rejection into the text the screen shows: what failed, then stderr as printed.
 * Never stdout, which may be a partial answer the caller has not validated.
 */
export function describeFailure(label: string, error: unknown): { kind: "spawn" | "exit"; message: string } {
  const failure = (typeof error === "object" && error !== null ? error : {}) as ExecFailure;
  const message = typeof failure.message === "string" ? failure.message.split("\n")[0] ?? "" : String(error);
  // A string code (ENOENT, EACCES, ...) means the process never ran; a number is its exit status.
  if (typeof failure.code === "string") return { kind: "spawn", message: tail(message) };
  const status = typeof failure.code === "number" ? `exit ${failure.code}` : `signal ${String(failure.signal ?? "-")}`;
  const stderr = typeof failure.stderr === "string" ? tail(failure.stderr) : "";
  return { kind: "exit", message: stderr ? `${label} ${status}\n${stderr}` : `${label} ${status}: ${tail(message)}` };
}
