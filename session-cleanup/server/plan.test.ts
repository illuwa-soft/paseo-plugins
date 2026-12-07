import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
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

/** A fake HOME with agent records, workspaces.json and a `paseo` stub on PATH. */
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "sc-plan-"));
  const bin = join(home, "bin");
  await mkdir(join(home, ".paseo/agents/p"), { recursive: true });
  await mkdir(join(home, ".paseo/projects"), { recursive: true });
  await mkdir(bin);
  const agents = [
    { id: "old", createdAt: hoursAgo(30), workspaceId: "w-old", labels: {} },
    { id: "mid", createdAt: hoursAgo(30), lastUserMessageAt: hoursAgo(30), workspaceId: "w-mid", labels: {} },
    { id: "bot", createdAt: hoursAgo(2), workspaceId: "w-bot", labels: { "paseo-bots.kind": "x" } },
    { id: "pinned", createdAt: hoursAgo(90), workspaceId: "w-pin", labels: {} },
    { id: "ask", createdAt: hoursAgo(90), workspaceId: "w-ask", labels: {}, requiresAttention: true, attentionReason: "permission" },
  ];
  await Promise.all(agents.map((a) => writeFile(join(home, ".paseo/agents/p", `${a.id}.json`), JSON.stringify(a))));
  const workspaces = [
    { workspaceId: "w-old", kind: "local", createdAt: hoursAgo(100) },
    { workspaceId: "w-mid", kind: "local", createdAt: hoursAgo(100) },
    { workspaceId: "w-bot", kind: "local", createdAt: hoursAgo(100) },
    { workspaceId: "w-pin", kind: "local", createdAt: hoursAgo(100), pinnedAt: hoursAgo(1) },
    { workspaceId: "w-ask", kind: "local", createdAt: hoursAgo(100) },
    { workspaceId: "w-empty", kind: "local", createdAt: hoursAgo(36) },
    { workspaceId: "w-kid", kind: "local", createdAt: hoursAgo(36), parentWorkspaceId: "w-empty" },
  ];
  await writeFile(join(home, ".paseo/projects/workspaces.json"), JSON.stringify(workspaces));
  const listed = workspaces.map((w) => ({ workspaceId: w.workspaceId, project: "p", name: w.workspaceId, background: false }));
  await writeFile(
    join(bin, "paseo"),
    `#!/bin/sh\ncase "$1 $2" in\n "workspace ls") echo '${JSON.stringify(listed)}';;\n "terminal ls") echo '[]';;\n *) exit 1;;\nesac\n`,
  );
  await chmod(join(bin, "paseo"), 0o755);
  const live = agents.map((a) => ({ id: a.id, name: a.id, status: "idle", workspaceId: a.workspaceId, labels: a.labels }));
  return { home, bin, live: JSON.stringify(live) };
}

function plan(fx: Awaited<ReturnType<typeof fixture>>, env: Record<string, string>) {
  return execFileSync("python3", ["-I", planPy], {
    input: fx.live,
    env: { HOME: fx.home, PATH: `${fx.bin}:/usr/bin:/bin`, CLEANUP_POLICY: "pin-ttl", ...env },
    encoding: "utf8",
  });
}

describe("plan.py settings", () => {
  it("defaults print the production reasons, children before parents", async () => {
    const fx = await fixture();
    const tsv = plan(fx, {});
    expect(tsv.split("\n").filter(Boolean)).toEqual([
      "archive\tbot\tai-idle-10m\tbot",
      "archive\told\tunpinned-idle-24h\told",
      "archive\tmid\tunpinned-idle-24h\tmid",
      // TSV names come from workspaces.json titles, which this fixture leaves out.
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
