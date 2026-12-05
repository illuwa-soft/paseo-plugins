import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dataPath, legacyPluginDir } from "./data-dir";
import { commandOf, loadedFromLegacy, moveLegacyFiles, nodePath, plistRepairs, plistXml, RUNNER_SCRIPT, type PlistFile } from "./jobs";

// Only the file moves and the pure plist logic are exercised here: nothing in
// this file calls launchctl or touches ~/Library/LaunchAgents.

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: vi.fn(actual.linkSync),
    renameSync: vi.fn(actual.renameSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  };
});

let paseoHome = "";
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  paseoHome = await mkdtemp(join(tmpdir(), "launchd-jobs-move-"));
  process.env.PASEO_HOME = paseoHome;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(paseoHome, { recursive: true, force: true });
});

/** No job is running; the tests never ask the real launchd. */
const idle = (): boolean => false;

describe.skipIf(process.platform !== "darwin")("node entry", () => {
  it("accepts an executable override and rejects invalid paths before a job is saved", () => {
    vi.stubEnv("PASEO_LAUNCHD_JOBS_NODE", process.execPath);
    expect(nodePath()).toBe(process.execPath);
    vi.stubEnv("PASEO_LAUNCHD_JOBS_NODE", "node");
    expect(() => nodePath()).toThrow("absolute executable path");
    vi.stubEnv("PASEO_LAUNCHD_JOBS_NODE", join(paseoHome, "missing-node"));
    expect(() => nodePath()).toThrow();
  });

  it("records shell signal termination using the conventional 128 plus signal code", async () => {
    const runner = join(newDir(), "runner.mjs");
    await put(runner, RUNNER_SCRIPT);
    const result = spawnSync(process.execPath, [runner, "backup", "kill -TERM $$"], {
      env: { ...process.env, HOME: paseoHome, PASEO_LAUNCHD_JOBS_DIR: newDir() },
    });
    expect(result.status).toBe(143);
    expect(JSON.parse(await readFile(join(newDir(), "runs/backup.jsonl"), "utf8")).exitCode).toBe(143);
  });
  it("writes a node plist and reads old shell jobs with trailing arguments", () => {
    const runner = join(newDir(), "runner.mjs");
    const command = "echo '<&>' --timeout-seconds 3600";
    const xml = plistXml({ slug: "backup", runner, path: "/usr/bin", spec: {
      name: "Backup", command, cwd: null, schedule: { type: "interval", seconds: 60 },
    } });
    const parsed = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", "-"], { input: xml, encoding: "utf8" }));
    expect(parsed.ProgramArguments).toEqual([nodePath(), runner, "backup", command]);
    expect(commandOf(parsed, runner)).toEqual({ command, managed: true });
    expect(commandOf({ ProgramArguments: ["/bin/zsh", join(newDir(), "runner.sh"), "backup", command, "unused"] }, runner))
      .toEqual({ command, managed: true });
    expect(commandOf({ ProgramArguments: ["/bin/zsh", "/elsewhere/runner.sh", "backup", command] }, runner).managed).toBe(false);
    expect(commandOf({ ProgramArguments: ["/bin/zsh", join(newDir(), "runner.sh"), null, "backup", command] }, runner).managed).toBe(false);
  });

  it("records output and timestamps, forwards exit codes and ignores an unused alternate command", async () => {
    const runner = join(newDir(), "runner.mjs");
    await put(runner, RUNNER_SCRIPT);
    const result = spawnSync(process.execPath, [runner, "backup", "echo output; echo failure >&2; exit 23", "echo alternate"], {
      env: { ...process.env, HOME: paseoHome, PASEO_LAUNCHD_JOBS_DIR: newDir() },
    });
    expect(result.status).toBe(23);
    const log = await readFile(join(newDir(), "logs/backup.log"), "utf8");
    expect(log).toMatch(/start\noutput\nfailure\n=== .* exit 23/);
    expect(log).not.toContain("alternate");
    const lines = (await readFile(join(newDir(), "runs/backup.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      startedAt: expect.stringMatching(/^\d{4}-.*Z$/), finishedAt: expect.stringMatching(/^\d{4}-.*Z$/),
      exitCode: 23, durationMs: expect.any(Number),
    });
    expect(JSON.parse(lines[0]!).durationMs).toBeGreaterThanOrEqual(0);
  });

  it("rotates the log before writing and retains the last 200 history records", async () => {
    const runner = join(newDir(), "runner.mjs");
    await put(runner, RUNNER_SCRIPT);
    await put(join(newDir(), "logs/backup.log"), "x".repeat(1048577));
    await put(join(newDir(), "runs/backup.jsonl"), (JSON.stringify({ old: "x".repeat(1000) }) + "\n").repeat(300));
    const result = spawnSync(process.execPath, [runner, "backup", "echo success"], {
      env: { ...process.env, HOME: paseoHome, PASEO_LAUNCHD_JOBS_DIR: newDir() },
    });
    expect(result.status).toBe(0);
    expect((await readFile(join(newDir(), "logs/backup.log.1"))).length).toBe(1048577);
    expect(await readFile(join(newDir(), "logs/backup.log"), "utf8")).toContain("success");
    const lines = (await readFile(join(newDir(), "runs/backup.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(200);
    expect(JSON.parse(lines.at(-1)!).exitCode).toBe(0);
  });
});

function newDir(): string {
  return join(paseoHome, "plugin-data", "launchd-jobs");
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content, "utf8");
}

function plist(runner: string, dir: string, log: string): PlistFile {
  return {
    ProgramArguments: ["/bin/zsh", runner, "backup", "echo hi"],
    EnvironmentVariables: { PATH: "/usr/bin", PASEO_LAUNCHD_JOBS_DIR: dir },
    StandardErrorPath: log,
  };
}

describe("plistRepairs", () => {
  it("repoints all three paths of a plist written before the move", () => {
    const legacy = legacyPluginDir();
    const repairs = plistRepairs(plist(join(legacy, "runner.sh"), legacy, join(legacy, "logs", "backup.log")), "backup");

    expect(repairs).toEqual([
      ["ProgramArguments", "-json", JSON.stringify(["/bin/zsh", join(newDir(), "runner.sh"), "backup", "echo hi"])],
      ["EnvironmentVariables.PASEO_LAUNCHD_JOBS_DIR", "-string", newDir()],
      ["StandardErrorPath", "-string", join(newDir(), "logs", "backup.log")],
    ]);
  });

  it("finishes a rewrite cut short after the runner was repointed", () => {
    const legacy = legacyPluginDir();
    const partial = plist(join(newDir(), "runner.sh"), legacy, join(legacy, "logs", "backup.log"));

    expect(plistRepairs(partial, "backup")).toEqual([
      ["EnvironmentVariables.PASEO_LAUNCHD_JOBS_DIR", "-string", newDir()],
      ["StandardErrorPath", "-string", join(newDir(), "logs", "backup.log")],
    ]);
  });

  it("leaves a plist that is already right, or not in the runner shape, alone", () => {
    expect(plistRepairs(plist(join(newDir(), "runner.sh"), newDir(), join(newDir(), "logs", "backup.log")), "backup")).toEqual([]);
    expect(plistRepairs({ ProgramArguments: ["/usr/bin/true"], StandardErrorPath: "/tmp/x.log" }, "backup")).toEqual([]);
  });
});

describe("loadedFromLegacy", () => {
  it("sees a loaded definition that still names the legacy directory anywhere, not only its runner", () => {
    const legacy = legacyPluginDir();
    const printed = (runner: string, dir: string) =>
      [
        "gui/501/com.paseo-plugins.launchd-jobs.backup = {",
        "\targuments = {",
        "\t\t/bin/zsh",
        `\t\t${runner}`,
        "\t}",
        `\tstderr path = ${join(dir, "logs", "backup.log")}`,
        "\tenvironment = {",
        `\t\tPASEO_LAUNCHD_JOBS_DIR => ${dir}`,
        "\t}",
        "}",
      ].join("\n");

    expect(loadedFromLegacy(printed(join(legacy, "runner.sh"), legacy))).toBe(true);
    expect(loadedFromLegacy(printed(join(newDir(), "runner.sh"), legacy))).toBe(true);
    expect(loadedFromLegacy(printed(join(newDir(), "runner.sh"), newDir()))).toBe(false);
  });
});

describe("moveLegacyFiles", () => {
  async function legacyInstall(): Promise<void> {
    const legacy = legacyPluginDir();
    await put(join(legacy, "runner.sh"), "#!/bin/zsh\n# the old runner\n");
    await put(join(legacy, "jobs.json"), '{"names":{"backup":"Backup"}}');
    await put(join(legacy, "logs", "backup.log"), "old log");
    await put(join(legacy, "runs", "backup.jsonl"), "old runs");
  }

  it("forwards the old runner to the new directory before anything moves, then moves the files", async () => {
    await legacyInstall();

    moveLegacyFiles(idle);

    const forwarder = await readFile(join(legacyPluginDir(), "runner.sh"), "utf8");
    expect(forwarder).toContain(`export PASEO_LAUNCHD_JOBS_DIR=${newDir()}`);
    expect(forwarder).toContain(`exec ${nodePath()} ${join(newDir(), "runner.mjs")} "$@"`);
    expect(await readFile(join(newDir(), "runner.mjs"), "utf8")).toBe(RUNNER_SCRIPT);
    expect(await readFile(join(newDir(), "jobs.json"), "utf8")).toContain("Backup");
    expect(await readFile(join(newDir(), "logs", "backup.log"), "utf8")).toBe("old log");
    expect(await readFile(join(newDir(), "runs", "backup.jsonl"), "utf8")).toBe("old runs");
    expect(await readdir(join(legacyPluginDir(), "logs"))).toEqual([]);
  });

  it("still moves the old logs when a forwarded fire has already created the new logs directory", async () => {
    await legacyInstall();
    await put(join(newDir(), "logs", "other.log"), "written through the forwarder");

    moveLegacyFiles(idle);

    expect(await readFile(join(newDir(), "logs", "backup.log"), "utf8")).toBe("old log");
    expect(await readFile(join(newDir(), "logs", "other.log"), "utf8")).toBe("written through the forwarder");
  });

  it.skipIf(process.platform !== "darwin")(
    "moves a job's own log first when it fires between the forwarder going in and the daemon's move",
    async () => {
      await legacyInstall();
      const actual = vi.mocked(fs.linkSync).getMockImplementation();
      // The daemon's first link is jobs.json; the job fires just before it.
      vi.mocked(fs.linkSync).mockImplementationOnce((from, to) => {
        execFileSync("/bin/zsh", [join(legacyPluginDir(), "runner.sh"), "backup", "echo fired"], {
          env: { ...process.env, HOME: paseoHome },
        });
        actual?.(from, to);
      });

      moveLegacyFiles(idle);

      const log = await readFile(join(newDir(), "logs", "backup.log"), "utf8");
      expect(log.startsWith("old log")).toBe(true);
      expect(log).toContain("fired");
      const runs = await readFile(join(newDir(), "runs", "backup.jsonl"), "utf8");
      expect(runs.startsWith("old runs")).toBe(true);
      expect(fs.existsSync(join(legacyPluginDir(), "logs", "backup.log"))).toBe(false);
      expect(fs.existsSync(join(legacyPluginDir(), "runs", "backup.jsonl"))).toBe(false);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "appends where the files are when a forwarded run cannot move them, so nothing is stranded",
    async () => {
      await legacyInstall();
      const actual = vi.mocked(fs.linkSync).getMockImplementation();
      vi.mocked(fs.linkSync).mockImplementationOnce((from, to) => {
        // The forwarder's `ln` fails, as it does across filesystems, while the job fires.
        fs.mkdirSync(join(newDir(), "logs"), { recursive: true });
        fs.mkdirSync(join(newDir(), "runs"), { recursive: true });
        fs.chmodSync(join(newDir(), "logs"), 0o555);
        fs.chmodSync(join(newDir(), "runs"), 0o555);
        try {
          execFileSync("/bin/zsh", [join(legacyPluginDir(), "runner.sh"), "backup", "echo fired"], {
            env: { ...process.env, HOME: paseoHome },
          });
        } finally {
          fs.chmodSync(join(newDir(), "logs"), 0o755);
          fs.chmodSync(join(newDir(), "runs"), 0o755);
        }
        expect(fs.existsSync(join(newDir(), "logs", "backup.log"))).toBe(false);
        actual?.(from, to);
      });

      moveLegacyFiles(idle);

      const log = await readFile(join(newDir(), "logs", "backup.log"), "utf8");
      expect(log.startsWith("old log")).toBe(true);
      expect(log).toContain("fired");
      const runs = await readFile(join(newDir(), "runs", "backup.jsonl"), "utf8");
      expect(runs.startsWith("old runs")).toBe(true);
      expect(runs).toContain('"exitCode":0');
      expect(fs.existsSync(join(legacyPluginDir(), "logs", "backup.log"))).toBe(false);
    },
  );

  it("replaces the old runner whole, and moves nothing, when the forwarder cannot be written", async () => {
    await legacyInstall();
    const writes = vi.mocked(fs.writeFileSync);
    const actual = writes.getMockImplementation();
    // The new runner lands; the forwarder's temporary file fails mid-write.
    writes.mockImplementationOnce((...args) => actual?.(...args)).mockImplementationOnce((path) => {
      fs.appendFileSync(path as string, "#!/bin/zsh\n# half a scr");
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });

    expect(moveLegacyFiles(idle)).toBe(false);

    expect(await readFile(join(legacyPluginDir(), "runner.sh"), "utf8")).toBe("#!/bin/zsh\n# the old runner\n");
    expect((await readdir(legacyPluginDir())).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await readFile(join(legacyPluginDir(), "logs", "backup.log"), "utf8")).toBe("old log");
    expect(fs.existsSync(join(newDir(), "jobs.json"))).toBe(false);
  });

  it("serves a file whose move failed from the old place until a later start moves it", async () => {
    await legacyInstall();
    vi.mocked(fs.linkSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    });

    expect(moveLegacyFiles(idle)).toBe(true);

    expect(dataPath("jobs.json")).toBe(join(legacyPluginDir(), "jobs.json"));
    expect(await readFile(join(newDir(), "logs", "backup.log"), "utf8")).toBe("old log");
  });

  it("never moves a running job's log and history, and moves them on a later start once it is idle", async () => {
    await legacyInstall();
    await put(join(legacyPluginDir(), "logs", "backup.log.1"), "older log");
    await put(join(legacyPluginDir(), "logs", "nightly.log"), "nightly log");
    await put(join(legacyPluginDir(), "runs", "nightly.jsonl"), "nightly runs");
    const asked: string[] = [];
    const running = (slug: string): boolean => {
      asked.push(slug);
      return slug === "backup";
    };

    expect(moveLegacyFiles(running)).toBe(true);

    expect(asked.sort()).toEqual(["backup", "nightly"]);
    for (const file of ["logs/backup.log", "logs/backup.log.1", "runs/backup.jsonl"]) {
      expect(fs.existsSync(join(legacyPluginDir(), file))).toBe(true);
      expect(fs.existsSync(join(newDir(), file))).toBe(false);
    }
    // The running job's history is read where it is meanwhile; everything else moved.
    expect(dataPath("runs/backup.jsonl")).toBe(join(legacyPluginDir(), "runs", "backup.jsonl"));
    expect(await readFile(join(newDir(), "logs", "nightly.log"), "utf8")).toBe("nightly log");
    expect(await readFile(join(newDir(), "runs", "nightly.jsonl"), "utf8")).toBe("nightly runs");
    expect(await readFile(join(newDir(), "jobs.json"), "utf8")).toContain("Backup");

    moveLegacyFiles(idle);

    expect(await readFile(join(newDir(), "logs", "backup.log"), "utf8")).toBe("old log");
    expect(await readFile(join(newDir(), "logs", "backup.log.1"), "utf8")).toBe("older log");
    expect(await readFile(join(newDir(), "runs", "backup.jsonl"), "utf8")).toBe("old runs");
    expect(fs.existsSync(join(legacyPluginDir(), "runs", "backup.jsonl"))).toBe(false);
  });

  it("does nothing for an install that never had the old directory", async () => {
    moveLegacyFiles(idle);

    expect(fs.existsSync(newDir())).toBe(false);
    expect(fs.existsSync(legacyPluginDir())).toBe(false);
  });
});

// The runner applies `dataPath`'s rule to each of its own files as it fires.
// Commands run through the macOS login shell.
describe.skipIf(process.platform !== "darwin")("the runner, choosing each file's place", () => {
  function fire(): void {
    const runner = join(newDir(), "runner.mjs");
    fs.mkdirSync(newDir(), { recursive: true });
    fs.writeFileSync(runner, RUNNER_SCRIPT, "utf8");
    execFileSync(process.execPath, [runner, "backup", "echo fired"], {
      env: { ...process.env, HOME: paseoHome, PASEO_LAUNCHD_JOBS_DIR: newDir() },
    });
  }

  function legacy(file: string): string {
    return join(legacyPluginDir(), file);
  }

  function current(file: string): string {
    return join(newDir(), file);
  }

  it("moves both files and appends in the new directory", async () => {
    await put(legacy("logs/backup.log"), "old log\n");
    await put(legacy("runs/backup.jsonl"), "old runs\n");

    fire();

    expect(await readFile(current("logs/backup.log"), "utf8")).toMatch(/^old log\n=== .* start\nfired\n/);
    expect(await readFile(current("runs/backup.jsonl"), "utf8")).toMatch(/^old runs\n\{"startedAt"/);
    expect(fs.existsSync(legacy("logs/backup.log"))).toBe(false);
    expect(fs.existsSync(legacy("runs/backup.jsonl"))).toBe(false);
  });

  it("splits a run between the folders when only one file can move, and the daemon joins the other later", async () => {
    await put(legacy("logs/backup.log"), "old log\n");
    await put(legacy("runs/backup.jsonl"), "old runs\n");
    await mkdir(current("runs"), { recursive: true });
    fs.chmodSync(current("runs"), 0o555);
    try {
      fire();
    } finally {
      fs.chmodSync(current("runs"), 0o755);
    }

    // The log moved and was appended to; the history could not move and was appended where it is.
    expect(await readFile(current("logs/backup.log"), "utf8")).toMatch(/^old log\n=== .* start\nfired\n/);
    expect(fs.existsSync(current("runs/backup.jsonl"))).toBe(false);
    expect(await readFile(legacy("runs/backup.jsonl"), "utf8")).toMatch(/^old runs\n\{"startedAt"/);
    expect(dataPath("runs/backup.jsonl")).toBe(legacy("runs/backup.jsonl"));

    // The next start moves the history, with the run in it.
    moveLegacyFiles(idle);
    expect(await readFile(current("runs/backup.jsonl"), "utf8")).toMatch(/^old runs\n\{"startedAt"/);
    expect(fs.existsSync(legacy("runs/backup.jsonl"))).toBe(false);
  });

  it("appends to the new copy when both folders have a file, leaving the old one alone", async () => {
    await put(legacy("logs/backup.log"), "old log\n");
    await put(current("logs/backup.log"), "new log\n");
    await put(legacy("runs/backup.jsonl"), "old runs\n");

    fire();

    expect(await readFile(current("logs/backup.log"), "utf8")).toMatch(/^new log\n=== .* start\nfired\n/);
    expect(await readFile(legacy("logs/backup.log"), "utf8")).toBe("old log\n");
    expect(dataPath("logs/backup.log")).toBe(current("logs/backup.log"));
    // The other file still follows its own rule.
    expect(await readFile(current("runs/backup.jsonl"), "utf8")).toMatch(/^old runs\n\{"startedAt"/);
  });

  it("starts fresh files in the new directory when neither folder has them", async () => {
    fire();

    expect(await readFile(current("logs/backup.log"), "utf8")).toMatch(/^=== .* start\nfired\n/);
    expect(await readFile(current("runs/backup.jsonl"), "utf8")).toMatch(/^\{"startedAt"/);
    expect(fs.existsSync(legacyPluginDir())).toBe(false);
  });
});
