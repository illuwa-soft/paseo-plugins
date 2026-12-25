import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLAN_SOURCE } from "./plan-source";

const here = dirname(fileURLToPath(import.meta.url));
const planPy = join(here, "plan.py");
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

it("plan-source.ts matches plan.py (run `npm run sync-plan`)", async () => {
  expect(PLAN_SOURCE).toBe(await readFile(planPy, "utf8"));
});

const AGENTS = [
  { id: "old", createdAt: hoursAgo(30), workspaceId: "w-old", labels: {} },
  { id: "mid", createdAt: hoursAgo(30), lastUserMessageAt: hoursAgo(30), workspaceId: "w-mid", labels: {} },
  { id: "bot", createdAt: hoursAgo(2), workspaceId: "w-bot", labels: { "paseo-bots.kind": "x" } },
  { id: "pinned", createdAt: hoursAgo(90), workspaceId: "w-pin", labels: {} },
  { id: "ask", createdAt: hoursAgo(90), workspaceId: "w-ask", labels: {}, requiresAttention: true, attentionReason: "permission" },
];
type FixtureAgent = { id: string; workspaceId: string; labels: Record<string, string>; status?: string } & Record<string, unknown>;
const WORKSPACES = [
  { workspaceId: "w-old", kind: "local", createdAt: hoursAgo(100) },
  { workspaceId: "w-mid", kind: "local", createdAt: hoursAgo(100) },
  { workspaceId: "w-bot", kind: "local", createdAt: hoursAgo(100) },
  { workspaceId: "w-pin", kind: "local", createdAt: hoursAgo(100), pinnedAt: hoursAgo(1) },
  { workspaceId: "w-ask", kind: "local", createdAt: hoursAgo(100) },
  { workspaceId: "w-empty", kind: "local", createdAt: hoursAgo(36) },
  { workspaceId: "w-kid", kind: "local", createdAt: hoursAgo(36), parentWorkspaceId: "w-empty" },
];

/** A fake HOME with agent records, `workspaces.v2.json` and a `paseo` stub on PATH. */
async function fixture(agents: FixtureAgent[] = AGENTS, workspaces = WORKSPACES) {
  const home = await mkdtemp(join(tmpdir(), "sc-plan-"));
  const bin = join(home, "bin");
  const projects = join(home, ".paseo/projects");
  await mkdir(join(home, ".paseo/agents/p"), { recursive: true });
  await mkdir(projects, { recursive: true });
  await mkdir(bin);
  await Promise.all(agents.map((a) => writeFile(join(home, ".paseo/agents/p", `${a.id}.json`), JSON.stringify(a))));
  await writeFile(join(home, ".paseo/config.json"), JSON.stringify({ worktrees: { root: join(home, "worktrees") } }));
  await writeFile(join(projects, "workspaces.v2.json"), JSON.stringify(workspaces));
  const listed = workspaces.map((w) => ({ workspaceId: w.workspaceId, project: "p", name: w.workspaceId, background: false }));
  await writeFile(
    join(bin, "paseo"),
    `#!/bin/sh\ncase "$1 $2" in\n "workspace ls") echo '${JSON.stringify(listed)}';;\n "terminal ls") echo '[]';;\n *) exit 1;;\nesac\n`,
  );
  await chmod(join(bin, "paseo"), 0o755);
  const live = agents.map((a) => ({ id: a.id, name: a.id, status: a.status ?? "idle", workspaceId: a.workspaceId, labels: a.labels }));
  /** Replaces a registry file with `content`, or removes it when `content` is null. */
  const registry = async (name: string, content: string | null) => {
    const path = join(projects, name);
    if (content === null) await rm(path, { recursive: true, force: true });
    else await writeFile(path, content);
  };
  return { home, bin, live: JSON.stringify(live), registry };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** plan.py's exit status and output. `env` overrides the pin-ttl policy it runs under. */
function run(fx: Fixture, env: Record<string, string>) {
  try {
    const stdout = execFileSync("python3", ["-I", planPy], {
      input: fx.live,
      env: { HOME: fx.home, PATH: `${fx.bin}:/usr/bin:/bin`, CLEANUP_POLICY: "pin-ttl", ...env },
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { status?: number | null; stdout: string; stderr: string };
    return { status: failed.status ?? -1, stdout: failed.stdout, stderr: failed.stderr };
  }
}

function plan(fx: Fixture, env: Record<string, string>) {
  const result = run(fx, env);
  if (result.status !== 0) throw new Error(`plan.py exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

describe("plan.py workspace registry", () => {
  it("falls back to workspaces.json only while workspaces.v2.json is missing", async () => {
    const fx = await fixture();
    const expected = plan(fx, {});
    await fx.registry("workspaces.json", JSON.stringify(WORKSPACES));
    await fx.registry("workspaces.v2.json", null);
    expect(plan(fx, {})).toBe(expected);
  });

  it("plans from workspaces.v2.json while both registry files exist", async () => {
    const fx = await fixture(
      [
        ...AGENTS,
        { id: "late", createdAt: hoursAgo(30), workspaceId: "w-late-pin", labels: {} },
        { id: "unpin", createdAt: hoursAgo(30), workspaceId: "w-unpin", labels: {} },
      ],
      [
        ...WORKSPACES,
        { workspaceId: "w-late-pin", kind: "local", createdAt: hoursAgo(100), pinnedAt: hoursAgo(2) },
        { workspaceId: "w-unpin", kind: "local", createdAt: hoursAgo(100) },
        { workspaceId: "w-new", kind: "local", createdAt: hoursAgo(36) },
      ],
    );
    // The older file is the registry as it was when the daemon stopped writing it.
    await fx.registry(
      "workspaces.json",
      JSON.stringify([...WORKSPACES, { workspaceId: "w-unpin", kind: "local", createdAt: hoursAgo(100), pinnedAt: hoursAgo(3) }]),
    );
    const doc = JSON.parse(plan(fx, { CLEANUP_EXPLAIN: "1" }));
    const why = Object.fromEntries(
      [...doc.agents, ...doc.workspaces].map((x: { id: string; result: string; reason: string }) => [x.id, `${x.result}:${x.reason}`]),
    );
    expect(why).toMatchObject({
      // Pinned after the daemon moved on: only the v2 file knows.
      late: "keep:pinned",
      "w-late-pin": "keep:pinned",
      // Unpinned since: only the older file still holds the pin.
      unpin: "archive:unpinned-idle-24h",
      "w-unpin": "archive:unpinned-empty-24h",
      // Created since: in the v2 file only, and empty for over 24 hours.
      "w-new": "archive:unpinned-empty-24h",
    });
  });

  it("archives nothing and exits 3 when the registry is not a list of records", async () => {
    const fx = await fixture();
    // The older file beside it is no fallback for a v2 file that cannot be read.
    await fx.registry("workspaces.json", JSON.stringify(WORKSPACES));
    // What a Paseo that moved the registry into paseo.db leaves at the v2 path.
    const tombstone = JSON.stringify({
      migratedToSqlite: true,
      database: "paseo.db",
      backupFile: "workspaces.v2.json.bak.2026-12-24T02-00-00",
      migratedAt: hoursAgo(1),
      message: "Workspaces are stored in paseo.db. Update Paseo to open this home.",
    });
    const unreadable = [tombstone, "null", '{"workspaces": []}', "[null]", '"workspaces"', "{", "", "  \n"];
    for (const content of unreadable) {
      await fx.registry("workspaces.v2.json", content);
      const result = run(fx, {});
      expect(result.status, JSON.stringify(content)).toBe(3);
      // Actions print only at the end, so no stdout means nothing is archived, rule 2 included.
      expect(result.stdout, JSON.stringify(content)).toBe("");
    }
    await fx.registry("workspaces.v2.json", tombstone);
    expect(run(fx, { CLEANUP_EXPLAIN: "1" }).stdout).toBe("");
    // The error names the file, since the plugin shows only plan.py's stderr tail.
    expect(run(fx, {}).stderr).toContain("workspaces.v2.json");

    // Present but not readable (a directory stands in for a permission error): no fallback either.
    await fx.registry("workspaces.v2.json", null);
    await mkdir(join(fx.home, ".paseo/projects/workspaces.v2.json"));
    expect(run(fx, {}).status).toBe(3);

    // The older file is held to the same standard once it is the one being read.
    await fx.registry("workspaces.v2.json", null);
    await fx.registry("workspaces.json", tombstone);
    expect(run(fx, {}).status).toBe(3);

    // Missing altogether.
    await fx.registry("workspaces.v2.json", null);
    await fx.registry("workspaces.json", null);
    expect(run(fx, {}).status).toBe(3);

    // An empty list is a registry with nothing pinned, so the plan still runs.
    await fx.registry("workspaces.v2.json", "[]");
    const empty = run(fx, {});
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain("archive\tpinned\tunpinned-idle-24h\tpinned");
    expect(empty.stdout).not.toContain("archive-workspace");
  });

  it("rule 5 reads the same registry for its pins", async () => {
    const created = [
      { workspaceId: "w-gone", kind: "local", createdAt: hoursAgo(48) },
      { workspaceId: "w-gone-pin", kind: "local", createdAt: hoursAgo(48), pinnedAt: hoursAgo(1) },
    ];
    const fx = await fixture(AGENTS, [...WORKSPACES, ...created]);
    // Two archived bot agents: each new workspace is an empty AI one (W1) unless it is pinned.
    for (const id of ["gone", "gone-pin"]) {
      await writeFile(
        join(fx.home, ".paseo/agents/p", `${id}.json`),
        JSON.stringify({ id, createdAt: hoursAgo(48), workspaceId: `w-${id}`, labels: { "paseo-bots.kind": "x" } }),
      );
    }
    // The older file predates w-gone and the pin on w-gone-pin.
    await fx.registry(
      "workspaces.json",
      JSON.stringify([...WORKSPACES, { workspaceId: "w-gone-pin", kind: "local", createdAt: hoursAgo(48) }]),
    );
    expect(plan(fx, { CLEANUP_POLICY: "", CLEANUP_WORKSPACES: "1" }).split("\n").filter(Boolean)).toEqual([
      "archive\tbot\tai-idle-10m\tbot",
      "archive-workspace\tw-gone\tw1-ai-empty\t",
    ]);
    // A v2 file that cannot be read is not replaced by the older one, which would archive
    // w-gone-pin: without pin-ttl nothing is at stake, so rule 5 is skipped.
    const plain = { CLEANUP_POLICY: "" };
    await fx.registry("workspaces.v2.json", '{"migratedToSqlite": true}');
    expect(plan(fx, { ...plain, CLEANUP_WORKSPACES: "1" }).split("\n").filter(Boolean)).toEqual([
      "archive\tbot\tai-idle-10m\tbot",
    ]);
    expect(JSON.parse(plan(fx, { ...plain, CLEANUP_EXPLAIN: "1" })).workspaces).toEqual([]);
  });
});

describe("plan.py settings", () => {
  it("defaults print the production reasons, children before parents", async () => {
    const fx = await fixture();
    const tsv = plan(fx, {});
    expect(tsv.split("\n").filter(Boolean)).toEqual([
      "archive\tbot\tai-idle-10m\tbot",
      "archive\told\tunpinned-idle-24h\told",
      "archive\tmid\tunpinned-idle-24h\tmid",
      // TSV names come from the registry's titles, which this fixture leaves out.
      "archive-workspace\tw-kid\tunpinned-empty-24h\t",
      "archive-workspace\tw-old\tunpinned-empty-24h\t",
      "archive-workspace\tw-mid\tunpinned-empty-24h\t",
      "archive-workspace\tw-empty\tunpinned-empty-24h\t",
    ]);
    // Explicit defaults print the same thing.
    expect(plan(fx, { CLEANUP_PIN_TTL_HOURS: "24", CLEANUP_AI_IDLE_MINUTES: "10", CLEANUP_AI_IDLE: "1", CLEANUP_RESUME: "1" })).toBe(tsv);
  });

  it("follows the TTL and the AI idle switch", async () => {
    const fx = await fixture();
    // 48h: nothing in the fixture is old enough, and the 2h-old bot is spared with rule 2 off.
    expect(plan(fx, { CLEANUP_PIN_TTL_HOURS: "48", CLEANUP_AI_IDLE: "0" })).toBe("");
    // 1h: the bot's workspace (2h) now qualifies too, and reasons carry the threshold.
    const short = plan(fx, { CLEANUP_PIN_TTL_HOURS: "1", CLEANUP_AI_IDLE: "0" }).split("\n").filter(Boolean);
    expect(short).toContain("archive\tbot\tunpinned-idle-1h\tbot");
    expect(short).toContain("archive-workspace\tw-bot\tunpinned-empty-1h\t");
    expect(short.some((line) => line.includes("ai-idle"))).toBe(false);
  });

  it("explains every agent and workspace", async () => {
    const fx = await fixture();
    const doc = JSON.parse(plan(fx, { CLEANUP_EXPLAIN: "1" }));
    const why = Object.fromEntries(
      [...doc.agents, ...doc.workspaces].map((x: { id: string; result: string; reason: string }) => [x.id, `${x.result}:${x.reason}`]),
    );
    expect(why).toMatchObject({
      pinned: "keep:pinned",
      ask: "keep:waiting-human",
      "w-pin": "keep:pinned",
      "w-ask": "keep:live-agent",
      bot: "archive:ai-idle-10m",
    });
    expect(doc.actions.map((a: { id: string }) => a.id)).toEqual(
      plan(fx, {}).split("\n").filter(Boolean).map((line) => line.split("\t")[1]),
    );
  });
});

describe("plan.py rule 6 (AI errors)", () => {
  const failed = (id: string, extra: Record<string, unknown> = {}): FixtureAgent => ({
    id,
    createdAt: hoursAgo(30),
    workspaceId: "w-old",
    labels: {},
    title: "Hub agent",
    status: "error",
    requiresAttention: true,
    attentionReason: "error",
    lastError: "Claude Code process exited with code 78",
    ...extra,
  });
  const AGENTS_6: FixtureAgent[] = [
    failed("err"),
    failed("err-young", { createdAt: hoursAgo(2) }),
    failed("err-limit", { lastError: "You've hit your usage limit · resets 3pm (Asia/Seoul)" }),
    failed("err-human", { title: "사람 세션" }),
    failed("err-ask", { persistence: { metadata: { asyncQuestions: [{ id: "q" }] } } }),
    failed("err-perm", { attentionReason: "permission" }),
  ];
  const archived = (tsv: string) => tsv.split("\n").filter(Boolean).map((line) => line.split("\t").slice(0, 3).join(" "));

  it("is off unless CLEANUP_AI_ERROR=1", async () => {
    const fx = await fixture(AGENTS_6, WORKSPACES);
    expect(archived(plan(fx, { CLEANUP_POLICY: "" })).filter((a) => a.includes("err"))).toEqual([]);
  });

  it("archives only old, AI-made, plain errors and frees their workspace", async () => {
    const fx = await fixture(AGENTS_6, WORKSPACES);
    const out = archived(plan(fx, { CLEANUP_POLICY: "", CLEANUP_AI_ERROR: "1" }));
    expect(out).toEqual(["archive err ai-error-24h"]);
    // Under pin-ttl the workspace still holds the young error, so it stays.
    const ttl = archived(plan(fx, { CLEANUP_AI_ERROR: "1", CLEANUP_AI_ERROR_HOURS: "1" }));
    expect(ttl).toContain("archive err-young ai-error-1h");
    expect(ttl).not.toContain("archive err-limit ai-error-1h");
  });

  it("lets pin-ttl archive the workspace an error agent held", async () => {
    const fx = await fixture([failed("err")], WORKSPACES);
    expect(archived(plan(fx, {}))).not.toContain("archive-workspace w-old unpinned-empty-24h");
    const out = archived(plan(fx, { CLEANUP_AI_ERROR: "1" }));
    expect(out).toContain("archive err ai-error-24h");
    expect(out).toContain("archive-workspace w-old unpinned-empty-24h");
  });
});
