import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema, type Settings } from "../../shared/contracts";
import { economicsSchema, jobInputsEdit } from "../../shared/economics";
import { CRITERIA_NOTE_ID, CRITERIA_SECTION, REFERENCE_NOTE_ID, SAFEGUARDS, type Safeguard } from "../../shared/research";
import type { Host } from "../agent";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { canonical, sha256 } from "../recommend/canonical";
import type { Workload } from "../recommend/engine";
import { startRecommendations } from "../recommend/service";
import { recommendationRoot } from "../recommend/store";
import type { ExecutorFactory } from "./executor";
import { researchService } from "./service";
import { containsSecret, CRITERIA_SNAPSHOT_FILE, CRITERIA_SNAPSHOT_SCHEMA } from "./snapshot";
import { BundleStore, researchRelative, researchRoot } from "./store";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-research-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
const jobId = job(3).jobId as string;
const workload: Workload = { complete: true, reason: null, items: [{ kind: "bid", ref: "bid-1", jobId: "other-job" }] };

function snapshot(patch: { section?: string; tamper?: string } = {}) {
  const section = `${CRITERIA_SECTION}\n- 유료 실체가 확인된 공고만 후보로 본다.`;
  const criteria = `# 기준\n\n${section}\n`;
  const reference = "# 참고 원문\n본문";
  return {
    schema: CRITERIA_SNAPSHOT_SCHEMA, revision: "2026-12-06",
    notes: [
      { noteId: CRITERIA_NOTE_ID, title: "기준", readPath: "private_wiki get_note_content", retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(criteria),
        content: patch.tamper ?? criteria,
        sections: [{ heading: CRITERIA_SECTION, retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(patch.section ?? section), content: section }] },
      { noteId: REFERENCE_NOTE_ID, title: "참고", readPath: "private_wiki get_note_content", retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(reference), content: reference },
    ],
  };
}

async function writeSnapshot(value: unknown) {
  await mkdir(researchRoot(handle), { recursive: true });
  await writeFile(join(researchRoot(handle), CRITERIA_SNAPSHOT_FILE), JSON.stringify(value));
}

/** A fake host whose agent creation is recorded and never reaches a daemon. */
function fakeHost() {
  const create = vi.fn(async (_input: unknown) => ({ id: `agent-${create.mock.calls.length}` }));
  return { create, host: { agents: { create } } as unknown as Host };
}

/** A fake executor that reports the given safeguards and creates an agent through the host on start. */
function fakeExecutor(enforced: readonly Safeguard[], options: { failStart?: boolean } = {}) {
  const start = vi.fn();
  const factory: ExecutorFactory = (host) => ({
    async capabilities() { return Object.fromEntries(enforced.map((id) => [id, true])); },
    async start(bundle, context) {
      start(bundle, context);
      if (options.failStart) throw new Error("boom");
      const agent = await host.agents.create({ idempotencyKey: `near-market:research:${context.claimKey}`, config: { provider: "fake", modeId: "fake" }, cwd: "/isolated", title: "research", prompt: "bundle" } as never);
      return { agentId: agent.id };
    },
  });
  return { factory, start };
}

interface Setup { amount?: string | null; budget?: string | null; hourlyRate?: string | null; snapshot?: unknown; executor?: ExecutorFactory; description?: string }

async function setup(options: Setup = {}) {
  const target = options.description === undefined ? job(3) : job(3, { description: options.description });
  const market = fakeMarket([{ body: { jobs: [job(1), job(2), target] } }, { body: { jobs: [] } }]);
  const values: Settings = configSchema.parse({ enabled: false, handle });
  const economicsValues = economicsSchema.parse({ hourlyRate: options.hourlyRate === undefined ? "20" : options.hourlyRate, costTableVersion: "t1" });
  const economics = { read: async () => ({ status: "ready", values: economicsValues }) };
  const recommendations = startRecommendations({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} },
    { board: async () => new MarketClient(TOKEN, market.request), root: recommendationRoot, now: () => new Date(), economics, workload: async () => workload });
  await recommendations.refresh(handle);
  const amount = options.amount === undefined ? "30" : options.amount;
  if (amount !== null) {
    const inputs = jobInputsEdit.parse({ amount, amountSource: "proposed", costs: [] });
    await recommendations.saveInputs({ handle, baseRevision: 0, job: { jobId, inputs } });
  }
  if (options.snapshot !== null) await writeSnapshot(options.snapshot ?? snapshot());
  const service = researchService({
    async recommendations(name) { return (await recommendations.read({ handle: name })).profiles.find((entry) => entry.handle === name) ?? null; },
    runRoot: recommendationRoot, economics, workload: async () => workload, workspace: async () => "workspace-1",
    ...(options.executor ? { executor: options.executor } : {}),
  });
  const budget = options.budget === undefined ? "40" : options.budget;
  if (budget !== null) await service.saveBudget(handle, budget);
  const requestsAfterCollect = market.calls.length;
  return { market, service, recommendations, requestsAfterCollect };
}

async function claimFiles(): Promise<string[]> {
  return readdir(join(researchRoot(handle), "claims")).catch(() => []);
}

async function bundleFiles(): Promise<string[]> {
  return readdir(join(researchRoot(handle), "bundles")).catch(() => []);
}

describe("capability gate", () => {
  it("with the default executor creates no agent, takes no claim and lists all six safeguards", async () => {
    const { service, recommendations, market, requestsAfterCollect } = await setup();
    const { host, create } = fakeHost();
    try {
      const result = await service.start({ handle, jobId }, host);
      expect(result).toMatchObject({ status: "blocked_capability", missing: [...SAFEGUARDS], cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "0", remainingUSDC: "3" } });
      expect(create).not.toHaveBeenCalled();
      expect(await claimFiles()).toEqual([]);
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("with a fake executor missing one safeguard never calls start or host.agents.create", async () => {
    const executor = fakeExecutor(SAFEGUARDS.filter((id) => id !== "time_hard_stop"));
    const { service, recommendations } = await setup({ executor: executor.factory });
    const { host, create } = fakeHost();
    try {
      for (let click = 0; click < 3; click += 1) {
        expect(await service.start({ handle, jobId }, host)).toMatchObject({ status: "blocked_capability", missing: ["time_hard_stop"] });
      }
      expect(executor.start).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally { recommendations.stop(); }
  });

  it("treats a capability report that fails or says anything but true as not enforced", async () => {
    const failing: ExecutorFactory = () => ({ capabilities: async () => { throw new Error("down"); }, start: vi.fn() });
    const vague: ExecutorFactory = () => ({ capabilities: async () => Object.fromEntries(SAFEGUARDS.map((id) => [id, "yes"])) as never, start: vi.fn() });
    for (const executor of [failing, vague]) {
      const { service, recommendations } = await setup({ executor });
      const { host, create } = fakeHost();
      try {
        expect(await service.start({ handle, jobId }, host)).toMatchObject({ status: "blocked_capability", missing: [...SAFEGUARDS] });
        expect(create).not.toHaveBeenCalled();
      } finally { recommendations.stop(); }
    }
  });
});

describe("input checks", () => {
  it("blocks on a missing criteria snapshot", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations } = await setup({ snapshot: null, executor: executor.factory });
    const { host, create } = fakeHost();
    try {
      expect(await service.start({ handle, jobId }, host)).toEqual({ status: "blocked_input", reasons: [{ code: "criteria_snapshot_missing", detail: join(researchRelative(handle), CRITERIA_SNAPSHOT_FILE) }] });
      expect(create).not.toHaveBeenCalled();
    } finally { recommendations.stop(); }
  });

  it("blocks on a note or section hash that does not match its content", async () => {
    for (const [patch, detail] of [[{ tamper: "# 기준\n바뀐 본문" }, CRITERIA_NOTE_ID], [{ section: "다른 절" }, CRITERIA_SECTION]] as const) {
      const executor = fakeExecutor(SAFEGUARDS);
      const { service, recommendations } = await setup({ snapshot: snapshot(patch), executor: executor.factory });
      const { host, create } = fakeHost();
      try {
        const result = await service.start({ handle, jobId }, host);
        expect(result).toMatchObject({ status: "blocked_input", reasons: [{ code: "criteria_hash_mismatch" }] });
        expect(JSON.stringify(result)).toContain(detail);
        expect(result.status === "blocked_input" && result.reasons[0]!.detail.startsWith(`${join(researchRelative(handle), CRITERIA_SNAPSHOT_FILE)}: `)).toBe(true);
        expect(executor.start).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      } finally { recommendations.stop(); }
    }
  });

  it("blocks on a snapshot without the required notes, or one carrying a secret", async () => {
    const withoutReference = { ...snapshot(), notes: snapshot().notes.slice(0, 1) };
    const secret = snapshot();
    const leaked = `# 참고\n${TOKEN}`;
    secret.notes[1] = { ...secret.notes[1]!, content: leaked, sha256: sha256(leaked) };
    for (const [value, code] of [[withoutReference, "criteria_snapshot_invalid"], [secret, "criteria_contains_secret"], [{ schema: "other" }, "criteria_snapshot_invalid"]] as const) {
      const { service, recommendations } = await setup({ snapshot: value, executor: fakeExecutor(SAFEGUARDS).factory });
      try {
        expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "blocked_input", reasons: [{ code }] });
      } finally { recommendations.stop(); }
    }
  });

  it("does not start paid research without A, the remaining budget and the hourly rate, and names each", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations } = await setup({ amount: null, budget: null, hourlyRate: null, executor: executor.factory });
    const { host, create } = fakeHost();
    try {
      const result = await service.start({ handle, jobId }, host);
      expect(result.status).toBe("blocked_input");
      expect(result.status === "blocked_input" && result.reasons.map(({ code }) => code)).toEqual(["amount_missing", "budget_missing", "hourly_rate_missing"]);
      expect(executor.start).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(await claimFiles()).toEqual([]);
    } finally { recommendations.stop(); }
  });

  it("does not start when the cap leaves nothing to reserve, or the job is not in the latest run", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations } = await setup({ budget: "0", executor: executor.factory });
    try {
      expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "blocked_input", reasons: [{ code: "budget_exhausted" }] });
      await service.saveBudget(handle, "10");
      expect(await service.start({ handle, jobId: "not-on-board" }, fakeHost().host)).toMatchObject({ status: "blocked_input", reasons: [{ code: "job_not_in_run" }, { code: "amount_missing" }] });
      expect(executor.start).not.toHaveBeenCalled();
    } finally { recommendations.stop(); }
  });

  it("answers unknown-profile for a handle that is not configured", async () => {
    const { service, recommendations } = await setup();
    try { expect(await service.start({ handle: "nobody", jobId }, fakeHost().host)).toEqual({ status: "unknown-profile" }); }
    finally { recommendations.stop(); }
  });
});

describe("claims", () => {
  it("takes one claim and starts once however often the same input is sent, then returns the existing agent at no extra cost", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations, market, requestsAfterCollect } = await setup({ executor: executor.factory });
    const { host, create } = fakeHost();
    try {
      const concurrent = await Promise.all(Array.from({ length: 5 }, () => service.start({ handle, jobId }, host)));
      const later = [await service.start({ handle, jobId }, host), await service.start({ handle, jobId }, host)];
      const started = concurrent.filter((result) => result.status === "started");
      expect(started).toHaveLength(1);
      expect(executor.start).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(await claimFiles()).toHaveLength(1);
      const first = started[0]!;
      expect(first).toMatchObject({ agentId: "agent-1", cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "3", remainingUSDC: "0" } });
      for (const result of later) {
        expect(result).toEqual({ status: "existing", state: "running", agentId: "agent-1", bundleHash: first.status === "started" ? first.bundleHash : "", claimKey: first.status === "started" ? first.claimKey : "", cost: first.status === "started" ? first.cost : null });
      }
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("answers a held claim before the input checks, so later input edits neither block it nor write another bundle", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations } = await setup({ executor: executor.factory });
    const { host, create } = fakeHost();
    try {
      const first = await service.start({ handle, jobId }, host);
      if (first.status !== "started") throw new Error(first.status);
      const bundles = await bundleFiles();
      expect(bundles).toEqual([`${first.bundleHash}.json`]);
      // A new A would change the bundle, and an empty budget would block a fresh start.
      const inputs = jobInputsEdit.parse({ amount: "45", amountSource: "proposed", costs: [] });
      expect(await recommendations.saveInputs({ handle, baseRevision: 1, job: { jobId, inputs } })).toMatchObject({ status: "saved" });
      await service.saveBudget(handle, null);
      expect(await service.start({ handle, jobId }, host)).toEqual({ status: "existing", state: "running", agentId: "agent-1", bundleHash: first.bundleHash, claimKey: first.claimKey, cost: first.cost });
      expect(await bundleFiles()).toEqual(bundles);
      expect(executor.start).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { recommendations.stop(); }
  });

  it("does not restart a start that failed", async () => {
    const executor = fakeExecutor(SAFEGUARDS, { failStart: true });
    const { service, recommendations } = await setup({ executor: executor.factory });
    try {
      expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "existing", state: "failed", agentId: null });
      expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "existing", state: "failed", agentId: null });
      expect(executor.start).toHaveBeenCalledTimes(1);
    } finally { recommendations.stop(); }
  });
});

describe("bundle", () => {
  it("is stored under PASEO_HOME, reads back with the same hash every time and holds no secret", async () => {
    const { service, recommendations, market } = await setup();
    try {
      const first = await service.start({ handle, jobId }, fakeHost().host);
      const second = await service.start({ handle, jobId }, fakeHost().host);
      if (first.status !== "blocked_capability" || second.status !== "blocked_capability") throw new Error(first.status);
      expect(second.bundleHash).toBe(first.bundleHash);
      expect(await readdir(join(researchRoot(handle), "bundles"))).toEqual([`${first.bundleHash}.json`]);
      const raw = await readFile(join(home, "plugin-data", "near-market", "research", sha256(handle), "bundles", `${first.bundleHash}.json`), "utf8");
      const bundle = await new BundleStore(researchRoot(handle)).read(first.bundleHash);
      expect(bundle.bundleHash).toBe(first.bundleHash);
      expect(bundle).toMatchObject({
        schema: "research-handoff-v1", requestId: first.claimKey,
        dedupe: { jobId, claimKey: first.claimKey },
        job: { jobId, sha256: expect.stringMatching(/^[0-9a-f]{64}$/), fields: { deliverySla: { value: null, reason: expect.any(String) } } },
        economics: { amount: "30", amountSource: "proposed" },
        capacity: { workload, workloadHash: sha256(canonical(workload)) },
        criteria: { revision: "2026-12-06" },
        limits: { costCapUSDC: "3", amount: "30", remainingPreAwardBudget: "40", hourlyRate: "20", wallClockMinutes: 120, checkpointMinutes: 60 },
        parent: { agentId: null, workspaceId: "workspace-1" },
        returnLocation: join("plugin-data", "near-market", "research", sha256(handle), "results", first.claimKey, "research-result-v1.json"),
      });
      expect(bundle.criteria.notes.map(({ noteId }) => noteId)).toEqual([CRITERIA_NOTE_ID, REFERENCE_NOTE_ID]);
      expect(bundle.recommendation.runId).toMatch(/^[0-9a-f-]{36}$/);
      expect(raw).not.toContain(TOKEN);
      expect(raw).not.toMatch(/authorization|bearer|aat_/i);
      expect(containsSecret(raw)).toBe(false);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("blocks a job whose board text carries a credential shape, and stores no bundle and no claim", async () => {
    for (const secret of [TOKEN, "whsec_xxxxxxxx", "Bearer abcdefghijklmn", "-----BEGIN RSA PRIVATE KEY-----"]) {
      const executor = fakeExecutor(SAFEGUARDS);
      const { service, recommendations, market } = await setup({ description: `Synthetic brief\n${secret}\n`, executor: executor.factory });
      const { host, create } = fakeHost();
      try {
        expect(await service.start({ handle, jobId }, host)).toMatchObject({ status: "blocked_input", reasons: [{ code: "bundle_contains_secret" }] });
        expect(await bundleFiles()).toEqual([]);
        expect(await claimFiles()).toEqual([]);
        expect(executor.start).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(market.posts()).toBe(0);
      } finally {
        recommendations.stop();
        await rm(join(home, "plugin-data"), { recursive: true, force: true });
      }
    }
  });

  it("refuses a stored bundle whose content no longer matches its hash", async () => {
    const { service, recommendations } = await setup();
    try {
      const result = await service.start({ handle, jobId }, fakeHost().host);
      if (result.status !== "blocked_capability") throw new Error(result.status);
      const path = join(researchRoot(handle), "bundles", `${result.bundleHash}.json`);
      const stored = JSON.parse(await readFile(path, "utf8"));
      await rm(path);
      await writeFile(path, JSON.stringify({ ...stored, limits: { ...stored.limits, costCapUSDC: "5" } }));
      await expect(new BundleStore(researchRoot(handle)).read(result.bundleHash)).rejects.toThrow("bundle_hash_mismatch");
    } finally { recommendations.stop(); }
  });
});

describe("pre-award budget", () => {
  it("stores the remaining budget in plugin-data and reads it back", async () => {
    const { service, recommendations } = await setup({ budget: null });
    try {
      expect(await service.readBudget(handle)).toEqual({ status: "ok", budget: { remainingPreAwardBudget: null, updatedAt: null } });
      const saved = await service.saveBudget(handle, "12.5");
      expect(saved).toMatchObject({ status: "ok", budget: { remainingPreAwardBudget: "12.5" } });
      expect(await service.readBudget(handle)).toEqual(saved);
      expect(await service.readBudget("nobody")).toEqual({ status: "unknown-profile" });
    } finally { recommendations.stop(); }
  });

  it("reads a damaged budget file as no budget, so paid research stays blocked without an RPC error", async () => {
    const executor = fakeExecutor(SAFEGUARDS);
    const { service, recommendations } = await setup({ budget: null, executor: executor.factory });
    try {
      for (const text of ["{not json", JSON.stringify({ remainingPreAwardBudget: "-1", updatedAt: null }), JSON.stringify({ remainingPreAwardBudget: "abc", updatedAt: null })]) {
        await writeFile(join(researchRoot(handle), "budget.json"), text);
        expect(await service.readBudget(handle)).toEqual({ status: "ok", budget: { remainingPreAwardBudget: null, updatedAt: null } });
        expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "blocked_input", reasons: [{ code: "budget_missing" }] });
      }
      expect(executor.start).not.toHaveBeenCalled();
    } finally { recommendations.stop(); }
  });
});
