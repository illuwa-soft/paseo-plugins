import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HUB_ORIGIN, triggersResultSchema } from "../shared/contracts";
import type { RunScript } from "./command";
import { type HostFiles, hostFiles, SCRATCH_PREFIX } from "./host-files";
import { compareTriggers, homeRefs, loadTriggers, parseTrigger, promptHeadings } from "./triggers";

const NOW = () => new Date("2026-12-07T03:04:05.000Z");
const HOME = "/home/someone";

// Small triggers shaped like the real ones: the fields compared, nothing else of substance.
const SAME = `name: same
enabled: false
on:
  github.pull_request:
    connection: example
    filters:
      from_users: [alice, "bot[bot]"]
run:
  agent: { provider: claude, model: m1, mode: auto }
  github:
    repositories: [example/one, example/two]
  prompt: |
    [Section one]
    body
    Section two:
    body
`;

/** Same trigger, written differently: key order and quoting differ, the values do not. */
const SAME_REWRITTEN = `name: same
enabled: false
run:
  github:
    repositories: [example/one, example/two]
  agent:
    mode: auto
    model: m1
    provider: claude
  prompt: |
    [Section one]
    body
    Section two:
    body
on:
  github.pull_request:
    filters:
      from_users: ["alice", 'bot[bot]']
    connection: "example"
`;

const flipped = (enabled: boolean) => `name: flipped
enabled: ${enabled}
on:
  schedule.tick:
    recurrence: { rule: FREQ=DAILY, timezone: Asia/Seoul }
run:
  agent: { provider: codex, mode: full-access }
  prompt: |
    Safety:
    Read ~/.factory/contract.md를 먼저 읽는다.
    Then run $HOME/.local/bin/tool and \${HOME}/missing/file.
    Again ~/.factory/contract.md.
`;

const REPO_ONLY = "name: repo-only\nenabled: true\non: {}\nrun:\n  prompt: |\n    Read ~/not/checked.md\n";
const HUB_ONLY = "name: hub-only\nenabled: false\non: {}\nrun:\n  prompt: x\n";

type FakeOptions = {
  repoFiles?: Record<string, string>;
  hubFiles?: Record<string, string>;
  repoFails?: unknown;
  hubFails?: unknown;
  hubStdout?: (count: number) => string;
  repoExtra?: Record<string, unknown>;
};

function graphql(files: Record<string, string>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        ...extra,
        defaultBranchRef: { name: "main", target: { oid: "0123456789abcdef0123456789abcdef01234567" } },
        object: {
          entries: [
            ...Object.entries(files).map(([name, text]) => ({ name, type: "blob", object: { text, isBinary: false } })),
            { name: "README.md", type: "blob", object: { text: "not a trigger", isBinary: false } },
          ],
        },
      },
    },
  });
}

/**
 * A `run` that answers `gh api graphql` from `repoFiles` and `paseo hub export` by writing
 * `hubFiles` into the directory it was given — the real scratch directory when `files` is real.
 */
function fakeRun(options: FakeOptions): RunScript & { calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const run = vi.fn(async (command: string, args: string[]) => {
    calls.push([command, args]);
    if (command === "gh") {
      if (options.repoFails) throw options.repoFails;
      return { stdout: graphql(options.repoFiles ?? {}, options.repoExtra), stderr: "" };
    }
    if (options.hubFails) throw options.hubFails;
    const dir = args[4] as string;
    const files = options.hubFiles ?? {};
    Object.entries(files).forEach(([name, text]) => writeFileSync(join(dir, name), text));
    const count = Object.keys(files).length;
    return { stdout: options.hubStdout?.(count) ?? JSON.stringify({ origin: HUB_ORIGIN, directory: dir, exported: count, unchanged: 0 }), stderr: "" };
  });
  return Object.assign(run, { calls });
}

/** The real host-files, with `exists` answered from a list so no real path is checked. */
function realFilesExcept(existing: string[]): HostFiles & { scratch: string[] } {
  const scratch: string[] = [];
  return {
    scratch,
    withScratchDir: (use) =>
      hostFiles.withScratchDir((dir) => {
        scratch.push(dir);
        return use(dir);
      }),
    readYamlFiles: (dir) => hostFiles.readYamlFiles(dir),
    exists: async (path) => existing.includes(path),
  };
}

describe("parsing helpers", () => {
  it("finds bracketed, markdown and short label lines as headings", () => {
    expect(promptHeadings("[A — #1]\ntext\n# Title\nRules:\na sentence that is long and ends with a colon here, too:\n  indented:\n")).toEqual([
      "[A — #1]",
      "# Title",
      "Rules:",
    ]);
  });

  it("collects ~/, $HOME/ and ${HOME}/ paths once each, stopping at prose and trailing dots", () => {
    expect(homeRefs("see ~/a/b.md를, ~/a/b.md. $HOME/bin/x ${HOME}/c/ and ~/ alone")).toEqual(["~/a/b.md", "~/bin/x", "~/c/"]);
  });

  it("reduces a trigger to the compared fields, ignoring key order and quoting", () => {
    const a = parseTrigger({ name: "same.yml", text: SAME });
    const b = parseTrigger({ name: "same.yml", text: SAME_REWRITTEN });
    expect(a.view).toEqual({
      enabled: false,
      on: ["github.pull_request"],
      filters: ["github.pull_request.connection: example", "github.pull_request.filters.from_users: [alice, bot[bot]]"],
      agent: "claude · m1 · auto · -",
      repos: ["example/one", "example/two"],
      headings: ["[Section one]", "Section two:"],
    });
    expect(b.view).toEqual(a.view);
  });

  it("names a YAML error by file, code and position, without the source around it", () => {
    expect(() => parseTrigger({ name: "bad.yml", text: "name: x\n  MARKER-SOURCE: [unclosed\n" })).toThrow(/^bad\.yml: [A-Z_]+/);
    try {
      parseTrigger({ name: "bad.yml", text: "name: x\n  MARKER-SOURCE: [unclosed\n" });
    } catch (error) {
      expect(String((error as Error).message)).not.toMatch(/MARKER/);
    }
  });
});

describe("compareTriggers", () => {
  const repo = [parseTrigger({ name: "a", text: SAME }), parseTrigger({ name: "b", text: flipped(true) }), parseTrigger({ name: "c", text: REPO_ONLY })];
  const hub = [parseTrigger({ name: "a", text: SAME_REWRITTEN }), parseTrigger({ name: "b", text: flipped(false) }), parseTrigger({ name: "d", text: HUB_ONLY })];

  it("marks a differing field and a one-sided trigger, and leaves an equal one clean", () => {
    expect(compareTriggers(repo, hub).map(({ name, drift, only }) => ({ name, drift, only }))).toEqual([
      { name: "flipped", drift: ["enabled"], only: null },
      { name: "hub-only", drift: [], only: "hub" },
      { name: "repo-only", drift: [], only: "repo" },
      { name: "same", drift: [], only: null },
    ]);
  });

  const variant = (enabled: string, draft: string, users: string, repos: string) =>
    parseTrigger({
      name: "v.yml",
      text: `name: v\nenabled: ${enabled}\non:\n  github.pull_request:\n    draft: ${draft}\n    from_users: ${users}\nrun:\n  github:\n    repositories: ${repos}\n`,
    });

  it("tells a boolean from the same word as a string, and one item with a comma from two items", () => {
    const base = variant("true", "true", "[a, b]", "[a, b]");
    const drift = (other: ReturnType<typeof variant>) => compareTriggers([base], [other])[0]?.drift;
    expect(drift(variant('"true"', "true", "[a, b]", "[a, b]"))).toEqual(["enabled"]);
    expect(drift(variant("true", '"true"', "[a, b]", "[a, b]"))).toEqual(["filters"]);
    expect(drift(variant("true", "true", '["a, b"]', "[a, b]"))).toEqual(["filters"]);
    expect(drift(variant("true", "true", "[a, b]", '["a, b"]'))).toEqual(["repos"]);
  });

  it("finds no drift in the same values written with other quoting or list style", () => {
    const base = variant("true", "true", "[a, b]", "[a, b]");
    const other = variant("true", "true", '["a", \'b\']', "\n      - a\n      - b");
    expect(compareTriggers([base], [other])[0]?.drift).toEqual([]);
  });

  it("judges no drift when a side is missing", () => {
    expect(compareTriggers(repo, null).every((row) => row.drift.length === 0 && row.only === null && row.hub === null)).toBe(true);
  });
});

describe("loadTriggers", () => {
  const existing = [`${HOME}/.factory/contract.md`, `${HOME}/.local/bin/tool`];
  const both = {
    repoFiles: { "same.yml": SAME, "flipped.yml": flipped(true), "repo-only.yml": REPO_ONLY },
    hubFiles: { "same.yml": SAME_REWRITTEN, "flipped.yml": flipped(false), "hub-only.yml": HUB_ONLY },
  };

  it("reads the repository with one gh call and the Hub with one export, with no key on the command line", async () => {
    const run = fakeRun(both);
    const files = realFilesExcept(existing);
    await loadTriggers({ run, files, home: HOME, now: NOW });
    expect(run.calls.map(([command, args]) => [command, args.slice(0, 2)])).toEqual(
      expect.arrayContaining([["gh", ["api", "graphql"]], ["paseo", ["hub", "export"]]]),
    );
    const exportCall = run.calls.find(([command]) => command === "paseo");
    expect(exportCall?.[1]).toEqual(["hub", "export", "--hub", HUB_ORIGIN, files.scratch[0], "--json"]);
    expect(run.calls.flatMap(([, args]) => args).join(" ")).not.toMatch(/api-key|credential/i);
  });

  it("returns both columns, the drift and one-sided rows", async () => {
    const result = await loadTriggers({ run: fakeRun(both), files: realFilesExcept(existing), home: HOME, now: NOW });
    expect(triggersResultSchema.parse(result)).toEqual(result);
    expect(result.repo).toEqual({ status: "ok", source: "illuwa-soft/paseo-hub@main (0123456)", count: 3 });
    expect(result.hub).toEqual({ status: "ok", source: HUB_ORIGIN, count: 3 });
    expect(result.compared).toBe(true);
    expect(result.triggers.map((row) => [row.name, row.repo?.enabled ?? null, row.hub?.enabled ?? null, row.drift, row.only])).toEqual([
      ["flipped", true, false, ["enabled"], null],
      ["hub-only", null, false, [], "hub"],
      ["repo-only", true, null, [], "repo"],
      ["same", false, false, [], null],
    ]);
    // flipped names three ~/ paths, but the Hub has it off, so none is checked.
    expect(result.triggers.find((row) => row.name === "flipped")?.refs).toEqual([]);
  });

  it("checks the ~/ paths of triggers the Hub runs, and only those", async () => {
    const hubFiles = { ...both.hubFiles, "flipped.yml": flipped(true) };
    const result = await loadTriggers({ run: fakeRun({ ...both, hubFiles }), files: realFilesExcept(existing), home: HOME, now: NOW });
    const refs = Object.fromEntries(result.triggers.map((row) => [row.name, row.refs]));
    expect(refs.flipped).toEqual([
      { path: "~/.factory/contract.md", exists: true },
      { path: "~/.local/bin/tool", exists: true },
      { path: "~/missing/file", exists: false },
    ]);
    // repo-only is enabled in the repository, but the Hub does not run it.
    expect(refs["repo-only"]).toEqual([]);
    expect(refs.same).toEqual([]);
  });

  it("keeps the repository column when the Hub export fails, and judges no drift", async () => {
    const result = await loadTriggers({
      run: fakeRun({
        ...both,
        hubFails: Object.assign(new Error("Command failed: paseo hub export"), { code: 1, stderr: "Error: not logged in\n" }),
      }),
      files: realFilesExcept(existing),
      home: HOME,
      now: NOW,
    });
    expect(result.hub).toEqual({ status: "error", source: HUB_ORIGIN, kind: "exit", message: "paseo hub export exit 1\nError: not logged in" });
    expect(result.compared).toBe(false);
    expect(result.triggers.map((row) => [row.name, row.drift, row.only, row.refs])).toEqual([
      ["flipped", [], null, []],
      ["repo-only", [], null, []],
      ["same", [], null, []],
    ]);
  });

  it("reports gh failing, a bad export summary and a file count mismatch as side errors", async () => {
    const ghFails = await loadTriggers({
      run: fakeRun({ ...both, repoFails: Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }) }),
      files: realFilesExcept([]),
      home: HOME,
      now: NOW,
    });
    expect(ghFails.repo).toEqual({ status: "error", source: "illuwa-soft/paseo-hub", kind: "spawn", message: "spawn gh ENOENT" });

    const notJson = await loadTriggers({ run: fakeRun({ ...both, hubStdout: () => "MARKER not json" }), files: realFilesExcept([]), home: HOME, now: NOW });
    expect(notJson.hub).toEqual({ status: "error", source: HUB_ORIGIN, kind: "json", message: "paseo hub export 출력이 JSON이 아닙니다 (15자)" });

    const short = await loadTriggers({
      run: fakeRun({ ...both, hubStdout: (count) => JSON.stringify({ exported: count + 1 }) }),
      files: realFilesExcept([]),
      home: HOME,
      now: NOW,
    });
    expect(short.hub).toMatchObject({ status: "error", kind: "files", message: "내보낸 파일 수가 다릅니다: 파일 3개, 보고 4개" });

    const badYaml = await loadTriggers({
      run: fakeRun({ ...both, hubFiles: { ...both.hubFiles, "same.yml": "name: x\n  bad: [\n" } }),
      files: realFilesExcept([]),
      home: HOME,
      now: NOW,
    });
    expect(badYaml.hub).toMatchObject({ status: "error", kind: "yaml" });
    expect(badYaml.hub.status === "error" && badYaml.hub.message).toMatch(/^same\.yml: /);
  });
});

describe("the scratch directory", () => {
  const scratchLeft = () => readdirSync(tmpdir()).filter((name) => name.startsWith(SCRATCH_PREFIX));
  let before: string[];
  beforeEach(() => {
    before = scratchLeft();
  });
  afterEach(() => {
    expect(scratchLeft().filter((name) => !before.includes(name))).toEqual([]);
  });

  const cases: [string, FakeOptions][] = [
    ["a successful export", { hubFiles: { "same.yml": SAME } }],
    ["the export exiting non-zero", { hubFails: Object.assign(new Error("Command failed"), { code: 1, stderr: "boom" }) }],
    ["the export never starting", { hubFails: Object.assign(new Error("spawn paseo ENOENT"), { code: "ENOENT" }) }],
    ["a summary that is not JSON", { hubFiles: { "same.yml": SAME }, hubStdout: () => "nope" }],
    ["a file that is not YAML", { hubFiles: { "same.yml": "a: [\n" } }],
    ["a file count mismatch", { hubFiles: { "same.yml": SAME }, hubStdout: () => JSON.stringify({ exported: 9 }) }],
  ];

  it.each(cases)("is made under the OS temp directory and removed after %s", async (_label, options) => {
    const files = realFilesExcept([]);
    await loadTriggers({ run: fakeRun({ repoFiles: {}, ...options }), files, home: HOME, now: NOW });
    expect(files.scratch).toHaveLength(1);
    const dir = files.scratch[0] as string;
    expect(dirname(dir)).toBe(resolve(tmpdir()));
    expect(dir.startsWith(join(tmpdir(), SCRATCH_PREFIX))).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it("is removed when the callback throws, and the error passes through", async () => {
    let seen = "";
    await expect(
      hostFiles.withScratchDir(async (dir) => {
        seen = dir;
        writeFileSync(join(dir, "x.yml"), "a: 1");
        throw new Error("thrown inside");
      }),
    ).rejects.toThrow("thrown inside");
    expect(existsSync(seen)).toBe(false);
  });

  it("is the only directory host-files will read YAML from", async () => {
    await expect(hostFiles.readYamlFiles(tmpdir())).rejects.toThrow(/not a live scratch directory/);
    let outside = "";
    await hostFiles.withScratchDir(async (dir) => {
      writeFileSync(join(dir, "a.yml"), "a: 1");
      writeFileSync(join(dir, "notes.txt"), "skip");
      expect(await hostFiles.readYamlFiles(dir)).toEqual([{ name: "a.yml", text: "a: 1" }]);
      outside = await hostFiles.readYamlFiles(join(dir, "..")).then(
        () => "read",
        (error: Error) => error.message,
      );
    });
    expect(outside).toMatch(/not a live scratch directory/);
  });
});

describe("no credential in the response or a log", () => {
  const MARKER = "MARKER-HUB-SECRET-7f3a";
  const saved = process.env.PASEO_HUB_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.PASEO_HUB_API_KEY;
    else process.env.PASEO_HUB_API_KEY = saved;
    vi.restoreAllMocks();
  });

  const secretTrigger = `name: secret
enabled: true
apiKey: ${MARKER}
on:
  github.issues:
    connection: example
run:
  agent: { provider: claude }
  credentials: { token: ${MARKER} }
  prompt: |
    Body line with ${MARKER} in it.
    Read ~/.paseo/x.md
`;

  it("carries no marker from the environment, the files, stdout or a failing stderr's head", async () => {
    process.env.PASEO_HUB_API_KEY = MARKER;
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const stdoutWrite = vi.spyOn(process.stdout, "write");
    const stderrWrite = vi.spyOn(process.stderr, "write");

    const ok = await loadTriggers({
      run: fakeRun({
        repoFiles: { "secret.yml": secretTrigger },
        repoExtra: { token: MARKER },
        hubFiles: { "secret.yml": secretTrigger },
        hubStdout: (count) => JSON.stringify({ exported: count, apiKey: MARKER, credentials: { key: MARKER } }),
      }),
      files: realFilesExcept([]),
      home: HOME,
      now: NOW,
    });
    expect(ok.compared).toBe(true);
    expect(ok.triggers[0]?.refs).toEqual([{ path: "~/.paseo/x.md", exists: false }]);

    const failed = await loadTriggers({
      run: fakeRun({
        repoFails: Object.assign(new Error("Command failed: gh"), { code: 1, stdout: MARKER, stderr: "HTTP 401" }),
        hubFails: Object.assign(new Error("Command failed: paseo"), { code: 1, stdout: MARKER, stderr: "Error: unauthorized" }),
      }),
      files: realFilesExcept([]),
      home: HOME,
      now: NOW,
    });
    expect(failed.compared).toBe(false);

    expect(JSON.stringify([ok, failed])).not.toContain(MARKER);
    logs.forEach((spy) => expect(spy).not.toHaveBeenCalled());
    [stdoutWrite, stderrWrite].forEach((spy) => expect(spy.mock.calls.flat().join("")).not.toContain(MARKER));
  });

  it("names no credential file and reads no key in any server module", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const sources = ["server/triggers.ts", "server/host-files.ts", "server/command.ts", "index.server.ts"].map((path) =>
      readFileSync(join(root, path), "utf8"),
    );
    sources.forEach((source) => expect(source).not.toMatch(/hub-credentials|PASEO_HUB_API_KEY|--api-key/));
  });
});
