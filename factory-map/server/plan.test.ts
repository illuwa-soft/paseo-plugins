import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { MAX_ERROR_CHARS, loadPlan, planScriptPath, type RunScript } from "./plan";

const FIXTURE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/install-plan-v1.json"), "utf8");
const NOW = () => new Date("2026-12-07T03:04:05.000Z");

function answering(stdout: string, stderr = ""): RunScript {
  return vi.fn(async () => ({ stdout, stderr }));
}

function failing(error: unknown): RunScript {
  return vi.fn(async () => {
    throw error;
  });
}

describe("loadPlan", () => {
  it("runs the sync checkout's install_plan.py with --json and returns the validated plan", async () => {
    const run = answering(FIXTURE);
    const result = await loadPlan({ run, script: planScriptPath("/home/user"), now: NOW });
    expect(run).toHaveBeenCalledExactlyOnceWith("python3", [
      "/home/user/.local/share/paseo-host/agents/harness/install_plan.py",
      "--json",
    ]);
    expect(result).toEqual({ status: "ok", ranAt: "2026-12-07T03:04:05.000Z", plan: JSON.parse(FIXTURE) });
  });

  it("carries nothing outside the plan's declared fields, nor stdout or stderr", async () => {
    const plan = JSON.parse(FIXTURE);
    plan.secret = "MARKER-TOP-LEVEL";
    plan.source.config = "MARKER-SOURCE";
    plan.entries[4].content = "MARKER-ENTRY-CONTENT";
    plan.entries[5].diff = "MARKER-ENTRY-DIFF";
    const result = await loadPlan({ run: answering(JSON.stringify(plan), "MARKER-STDERR"), now: NOW });
    const wire = JSON.stringify(result);
    expect(result.status).toBe("ok");
    expect(wire).not.toMatch(/MARKER/);
    expect(result).toEqual({ status: "ok", ranAt: "2026-12-07T03:04:05.000Z", plan: JSON.parse(FIXTURE) });
  });

  it("reports a different schema as an error with the value it got", async () => {
    const plan = { ...JSON.parse(FIXTURE), schema: "install-plan/v2" };
    const result = await loadPlan({ run: answering(JSON.stringify(plan)), now: NOW });
    expect(result).toEqual({
      status: "error",
      ranAt: "2026-12-07T03:04:05.000Z",
      kind: "schema",
      message: 'schema 불일치: "install-plan/v2" (기대값 "install-plan/v1")',
    });
  });

  it("reports a missing schema and a malformed entry as schema errors", async () => {
    const { schema: _schema, ...unversioned } = JSON.parse(FIXTURE);
    const missing = await loadPlan({ run: answering(JSON.stringify(unversioned)), now: NOW });
    expect(missing).toMatchObject({ status: "error", kind: "schema", message: 'schema 불일치: undefined (기대값 "install-plan/v1")' });

    const plan = JSON.parse(FIXTURE);
    plan.entries[1].status = "broken";
    const malformed = await loadPlan({ run: answering(JSON.stringify(plan)), now: NOW });
    expect(malformed.status).toBe("error");
    if (malformed.status !== "error") return;
    expect(malformed.kind).toBe("schema");
    expect(malformed.message).toMatch(/^install-plan\/v1 형식 오류\nentries\.1\.status: /);
  });

  it("reports stdout that is not JSON without echoing it", async () => {
    const result = await loadPlan({ run: answering("MARKER not json"), now: NOW });
    expect(result).toEqual({
      status: "error",
      ranAt: "2026-12-07T03:04:05.000Z",
      kind: "json",
      message: "install_plan.py 출력이 JSON이 아닙니다 (15자)",
    });
  });

  it("reports a non-zero exit with the script's stderr as printed", async () => {
    const result = await loadPlan({
      run: failing(Object.assign(new Error("Command failed: python3 install_plan.py --json\nTraceback"), {
        code: 1,
        stdout: "MARKER-PARTIAL-STDOUT",
        stderr: "Traceback (most recent call last):\nValueError: boom\n",
      })),
      now: NOW,
    });
    expect(result).toEqual({
      status: "error",
      ranAt: "2026-12-07T03:04:05.000Z",
      kind: "exit",
      message: "install_plan.py exit 1\nTraceback (most recent call last):\nValueError: boom",
    });
  });

  it("keeps only the end of a long stderr", async () => {
    const stderr = `${"x".repeat(MAX_ERROR_CHARS)}END`;
    const result = await loadPlan({ run: failing(Object.assign(new Error("failed"), { code: 1, stderr })), now: NOW });
    expect(result.status === "error" && result.message).toBe(`install_plan.py exit 1\n…${stderr.slice(-MAX_ERROR_CHARS)}`);
  });

  it("reports a process that never started as a spawn error", async () => {
    const result = await loadPlan({
      run: failing(Object.assign(new Error("spawn python3 ENOENT"), { code: "ENOENT" })),
      now: NOW,
    });
    expect(result).toEqual({ status: "error", ranAt: "2026-12-07T03:04:05.000Z", kind: "spawn", message: "spawn python3 ENOENT" });
  });

  it("reports a killed process by its signal", async () => {
    const result = await loadPlan({
      run: failing(Object.assign(new Error("Command failed"), { code: null, signal: "SIGTERM", stderr: "" })),
      now: NOW,
    });
    expect(result).toMatchObject({ kind: "exit", message: "install_plan.py signal SIGTERM: Command failed" });
  });

  it("shows python's own error when the real script is absent", async () => {
    const result = await loadPlan({ script: "/nonexistent/factory-map/install_plan.py", now: NOW });
    expect(result).toMatchObject({ status: "error", kind: "exit" });
    expect(result.status === "error" && result.message).toMatch(/^install_plan\.py exit 2\n.*install_plan\.py/s);
  });
});
