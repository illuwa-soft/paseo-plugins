/** Written atomically into plugin-data; launchd starts Node before the login shell. */
export const RUNNER_SCRIPT = String.raw`// Written by the launchd-jobs Paseo plugin; rewritten whenever a job is saved.
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";

const [slug, command] = process.argv.slice(2);
const dir = process.env.PASEO_LAUNCHD_JOBS_DIR;
if (!slug || !command || !dir) throw new Error("Expected slug, command and PASEO_LAUNCHD_JOBS_DIR");
const legacy = join(dirname(dirname(dir)), "plugins", basename(dir));

// Match dataPath file by file, including a failed move or two existing copies.
function place(entry) {
  const current = join(dir, entry);
  const old = join(legacy, entry);
  if (basename(dirname(dir)) === "plugin-data" && existsSync(old) && !existsSync(current)) {
    try {
      mkdirSync(dirname(current), { recursive: true });
      linkSync(old, current);
      unlinkSync(old);
    } catch {}
  }
  return existsSync(current) || !existsSync(old) ? current : old;
}

const log = place("logs/" + slug + ".log");
const runs = place("runs/" + slug + ".jsonl");
mkdirSync(dirname(log), { recursive: true });
mkdirSync(dirname(runs), { recursive: true });
if (existsSync(log) && statSync(log).size > 1048576) renameSync(log, log + ".1");
const timestamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const startedAt = timestamp();
const start = process.hrtime.bigint();
const output = openSync(log, "a");
let exitCode;
try {
  appendFileSync(output, "=== " + startedAt + " start\n");
  // Extra wrapper arguments were unused by runner.sh. Timeout options belong to command.
  exitCode = await new Promise((resolve) => {
    const child = spawn("/bin/zsh", ["-lc", command], { stdio: ["inherit", output, output] });
    child.once("error", (error) => {
      appendFileSync(output, String(error) + "\n");
      resolve(127);
    });
    child.once("exit", (code, signal) => resolve(code ?? (128 + (constants.signals[signal] ?? 0))));
  });
  appendFileSync(output, "=== " + timestamp() + " exit " + exitCode + "\n");
} finally {
  closeSync(output);
}
const record = { startedAt, finishedAt: timestamp(), exitCode, durationMs: Math.round(Number(process.hrtime.bigint() - start) / 1e6) };
appendFileSync(runs, JSON.stringify(record) + "\n");
if (statSync(runs).size > 262144) {
  const lines = readFileSync(runs, "utf8").trimEnd().split("\n");
  writeFileSync(runs + ".tmp", lines.slice(-200).join("\n") + "\n");
  renameSync(runs + ".tmp", runs);
}
process.exitCode = exitCode;
`;
