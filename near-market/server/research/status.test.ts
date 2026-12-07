import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema, type Settings } from "../../shared/contracts";
import { economicsSchema, jobInputsEdit } from "../../shared/economics";
import { CRITERIA_NOTE_ID, CRITERIA_SECTION, REFERENCE_NOTE_ID, SAFEGUARDS, type Safeguard } from "../../shared/research";
import { CHECKPOINT_FILE, CHECKPOINT_SCHEMA, RESULT_FILE, RESULT_POLICY } from "../../shared/research-status";
import type { Host } from "../agent";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { sha256 } from "../recommend/canonical";
import { startRecommendations } from "../recommend/service";
import { recommendationRoot } from "../recommend/store";
import type { StoredBundle } from "./bundle";
import type { ExecutorFactory } from "./executor";
import { resultHashOf } from "./result";
import { researchService } from "./service";
import { CRITERIA_SNAPSHOT_FILE, CRITERIA_SNAPSHOT_SCHEMA } from "./snapshot";
import { attemptLimits } from "./state";
import { attemptIdOf, ClaimStore, researchRoot } from "./store";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-research-status-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
const jobId = job(3).jobId as string;
const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const minutes = (n: number) => n * 60_000;

function snapshot() {
  const section = `${CRITERIA_SECTION}\n- 유료 실체가 확인된 공고만 후보로 본다.`;
  const criteria = `# 기준\n\n${section}\n`;
  const reference = "# 참고 원문\n본문";
  return {
    schema: CRITERIA_SNAPSHOT_SCHEMA, revision: "2026-12-06",
    notes: [
      { noteId: CRITERIA_NOTE_ID, title: "기준", readPath: "private_wiki get_note_content", retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(criteria), content: criteria,
        sections: [{ heading: CRITERIA_SECTION, retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(section), content: section }] },
      { noteId: REFERENCE_NOTE_ID, title: "참고", readPath: "private_wiki get_note_content", retrievedAt: "2026-12-07T00:00:00Z", sha256: sha256(reference), content: reference },
    ],
  };
}

interface Context { claimKey: string; attemptId: string; returnPath: string; bundleHash: string; limits?: unknown }

/** A fake host whose agent creation is recorded and never reaches a daemon. */
function fakeHost() {
  const create = vi.fn(async (_input: unknown) => ({ id: `agent-${create.mock.calls.length}` }));
  return { create, host: { agents: { create } } as unknown as Host };
}

/** A fake executor: reports the given safeguards, creates an agent through the host, and records each start's context. */
function fakeExecutor(options: { enforced?: readonly Safeguard[]; fail?: () => boolean } = {}) {
  const contexts: Context[] = [];
  const bundles: StoredBundle[] = [];
  let enforced: readonly Safeguard[] = options.enforced ?? SAFEGUARDS;
  const factory: ExecutorFactory = (host) => ({
    async capabilities() { return Object.fromEntries(enforced.map((id) => [id, true])); },
    async start(bundle, context) {
      // The service hands over the stored bundle, which carries its hash.
      contexts.push({ ...context, bundleHash: (bundle as StoredBundle).bundleHash });
      bundles.push(structuredClone(bundle as StoredBundle));
      if (options.fail?.()) throw new Error("boom");
      const agent = await host.agents.create({ idempotencyKey: `near-market:research:${context.attemptId}`, config: { provider: "fake", modeId: "fake" }, cwd: "/isolated", title: "research", prompt: "bundle" } as never);
      return { agentId: agent.id };
    },
  });
  return { factory, contexts, bundles, enforce(ids: readonly Safeguard[]) { enforced = ids; } };
}

async function setup(executor: ExecutorFactory) {
  const market = fakeMarket([{ body: { jobs: [job(1), job(2), job(3)] } }, { body: { jobs: [] } }]);
  const values: Settings = configSchema.parse({ enabled: false, handle });
  const economicsValues = economicsSchema.parse({ hourlyRate: "20", costTableVersion: "t1" });
  const economics = { read: async () => ({ status: "ready", values: economicsValues }) };
  const recommendations = startRecommendations({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} },
    { board: async () => new MarketClient(TOKEN, market.request), root: recommendationRoot, now: () => new Date(), economics, workload: async () => null });
  await recommendations.refresh(handle);
  await recommendations.saveInputs({ handle, baseRevision: 0, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed", costs: [] }) } });
  await mkdir(researchRoot(handle), { recursive: true });
  await writeFile(join(researchRoot(handle), CRITERIA_SNAPSHOT_FILE), JSON.stringify(snapshot()));
  const clock = { at: T0 };
  // A new service is what a daemon restart gives: the same plugin-data, no memory of in-flight starts.
  const service = () => researchService({
    async recommendations(name) { return (await recommendations.read({ handle: name })).profiles.find((entry) => entry.handle === name) ?? null; },
    runRoot: recommendationRoot, economics, workspace: async () => "workspace-1", executor, now: () => new Date(clock.at),
  });
  const first = service();
  await first.saveBudget(handle, "40");
  return { market, recommendations, service: first, restart: service, clock, requestsAfterCollect: market.calls.length };
}

function resultDocument(context: Context, patch: Record<string, unknown> = {}) {
  const document = {
    schema: "research-result-v1", requestId: context.claimKey, attemptId: context.attemptId, inputHash: context.bundleHash,
    commit: "a".repeat(40), scope: null, status: "ready_draft",
    proposalDraft: { text: "합성 제안서 초안", checks: [{ rule: "6000자 이하", ok: true, detail: null }] },
    evidence: [{ claim: "열 선택 차이", source: "repo", commit: "a".repeat(40), path: "src/select.ts", lineRange: "10-14", quote: null, command: "npm test",
      exit: 1, expectedIndependent: 0, actual: 1, control: "정상 입력 일치", mutation: "결함 복원 검출", result: "verified", artifactHash: null }],
    checkedAndFine: ["파서 경로"], rejectedHypotheses: ["캐시 문제"],
    cost: { incurred: "1.25", reserved: "0", remaining: "1.75", low: null, base: null, high: null, units: "USDC", rateVersion: "t1" },
    netLow: "20", netBase: "25", netHigh: "27.5",
    checkpoint: { elapsedMinutes: 60, at: "2026-12-07T02:00:00.000Z", choice: "continue", reason: "필수 3건 중 2건 입증, 잔여 비용 충분",
      basis: { provenCandidates: 2, requiredFindings: 3, differences: ["기대 0, 실제 1"], rejected: [], remainingUSDC: "1.75", remainingMinutes: 60, formatFeasible: true }, routerRecord: null },
    unknowns: ["나머지 1건"], nextEvidence: ["두 번째 경로의 실제 출력"],
    ...patch,
  };
  return { ...document, resultHash: resultHashOf(document) };
}

function checkpointDocument(context: Context) {
  const document = {
    schema: CHECKPOINT_SCHEMA, requestId: context.claimKey, attemptId: context.attemptId, inputHash: context.bundleHash,
    checkpoint: { elapsedMinutes: 60, at: "2026-12-07T02:00:00.000Z", choice: "narrow", reason: "필수 조건 보존, 두 번째 경로만 조사",
      basis: { provenCandidates: 1, requiredFindings: 3, differences: ["기대 0, 실제 1"], rejected: ["캐시 가설"], remainingUSDC: "2", remainingMinutes: 60, formatFeasible: null },
      routerRecord: { source: "direct", confidence: null, reason: "router 실패로 직접 판단" } },
    cost: { incurred: "1", reserved: "2", remaining: "2", low: null, base: null, high: null, units: "USDC", rateVersion: "t1" },
  };
  return { ...document, resultHash: resultHashOf(document) };
}

async function writeReturned(context: Context, file: string, value: unknown) {
  const directory = join(researchRoot(handle), "results", context.claimKey);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, file), typeof value === "string" ? value : JSON.stringify(value));
}

async function entry(service: ReturnType<typeof researchService>) {
  const status = await service.status({ handle, jobId });
  if (status.status !== "ok") throw new Error(status.status);
  expect(status.entries).toHaveLength(1);
  return status.entries[0]!;
}

describe("result receipt", () => {
  it("registers a valid result once, and it survives a restart and a later rewrite of the return file", async () => {
    const executor = fakeExecutor();
    const { service, restart, recommendations, market, requestsAfterCollect } = await setup(executor.factory);
    const { host } = fakeHost();
    try {
      expect(await service.start({ handle, jobId }, host)).toMatchObject({ status: "started" });
      const context = executor.contexts[0]!;
      expect(context.returnPath).toBe(join(home, "plugin-data", "near-market", "research", sha256(handle), "results", context.claimKey, RESULT_FILE));
      expect(context.attemptId).toBe(attemptIdOf(context.claimKey, 1));
      expect((await entry(service)).state).toBe("running");

      const written = resultDocument(context);
      await writeReturned(context, RESULT_FILE, written);
      const registered = await entry(service);
      expect(registered).toMatchObject({
        state: "result", reason: null, rejection: null, canResume: false,
        result: { status: "ready_draft", resultHash: written.resultHash, unknowns: ["나머지 1건"], evidence: [{ claim: "열 선택 차이", result: "verified" }] },
        cost: { capUSDC: "3", incurredUSDC: "1.25", reservedUSDC: "0", remainingUSDC: "1.75", estimated: false },
        checkpoint: { choice: "continue" },
      });
      // The server keeps its own copy, read back from the temporary PASEO_HOME.
      const stored = JSON.parse(await readFile(join(researchRoot(handle), "registered", context.claimKey, `${context.attemptId}.json`), "utf8"));
      expect(stored.result.resultHash).toBe(written.resultHash);

      await writeReturned(context, RESULT_FILE, resultDocument(context, { status: "partial" }));
      expect((await entry(restart())).result).toMatchObject({ status: "ready_draft", resultHash: written.resultHash });
      expect(executor.contexts).toHaveLength(1);
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("refuses a schema violation, an inputHash or hash mismatch, an oversized file, a symlink and another attempt's file, with the reason", async () => {
    const executor = fakeExecutor();
    const { service, recommendations, market, requestsAfterCollect } = await setup(executor.factory);
    try {
      await service.start({ handle, jobId }, fakeHost().host);
      const context = executor.contexts[0]!;
      const tampered = { ...resultDocument(context), status: "partial" };
      const cases: [unknown, string, string?][] = [
        // A ready_draft may not carry an approval or submission state: unknown keys are a schema violation.
        [resultDocument(context, { approvalState: "approved" }), "schema_violation", "+approvalState"],
        [resultDocument(context, { submitted: true }), "schema_violation", "+submitted"],
        [resultDocument(context, { status: "approved" }), "schema_violation", "status"],
        [resultDocument(context, { cost: { ...resultDocument(context).cost, incurred: "1e3" } }), "schema_violation", "cost.incurred"],
        [resultDocument({ ...context, bundleHash: "f".repeat(64) }), "input_hash_mismatch"],
        [tampered, "hash_mismatch"],
        [resultDocument({ ...context, attemptId: attemptIdOf(context.claimKey, 2) }), "attempt_mismatch"],
        [resultDocument({ ...context, claimKey: "0".repeat(64) }), "request_mismatch"],
        [resultDocument(context, { unknowns: ["x".repeat(RESULT_POLICY.maxBytes)] }), "too_large"],
        ["{not json", "invalid_json"],
      ];
      for (const [value, code, detail] of cases) {
        await writeReturned(context, RESULT_FILE, value);
        const current = await entry(service);
        expect(current).toMatchObject({ state: "running", result: null, rejection: { code, file: RESULT_FILE } });
        if (detail) expect(current.rejection?.detail).toContain(detail);
      }
      const path = join(researchRoot(handle), "results", context.claimKey, RESULT_FILE);
      const outside = join(home, "outside.json");
      await writeFile(outside, JSON.stringify(resultDocument(context)));
      await rm(path);
      await symlink(outside, path);
      expect((await entry(service)).rejection).toMatchObject({ code: "not_regular_file" });
      expect(await readdir(join(researchRoot(handle), "registered")).catch(() => [])).toEqual([]);
      // The refusal is recorded under plugin-data; the detail quotes no file content.
      const recorded = JSON.parse(await readFile(join(researchRoot(handle), "rejections", context.claimKey, `${context.attemptId}.${RESULT_FILE}`), "utf8"));
      expect(recorded.code).toBe("not_regular_file");
      expect(executor.contexts).toHaveLength(1);
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });
});

describe("states", () => {
  it("shows the 60-minute judgment, then interrupts at the 120-minute hard stop and never starts the executor again on polls or a restart", async () => {
    const executor = fakeExecutor();
    const { service, restart, recommendations, clock, market, requestsAfterCollect } = await setup(executor.factory);
    const { host, create } = fakeHost();
    try {
      await service.start({ handle, jobId }, host);
      const context = executor.contexts[0]!;
      expect(await entry(service)).toMatchObject({ state: "running", checkpointDueAt: "2026-12-07T02:00:00.000Z", deadlineAt: "2026-12-07T03:00:00.000Z" });
      clock.at = T0 + minutes(61);
      await writeReturned(context, CHECKPOINT_FILE, checkpointDocument(context));
      expect(await entry(service)).toMatchObject({
        state: "checkpoint", checkpoint: { choice: "narrow", basis: { provenCandidates: 1 }, routerRecord: { source: "direct" } },
        cost: { incurredUSDC: "1", reservedUSDC: "2", remainingUSDC: "0", estimated: false },
      });
      clock.at = T0 + minutes(120);
      for (const instance of [service, restart(), restart()]) {
        for (let poll = 0; poll < 3; poll += 1) {
          // Both limits are used up, so the screen offers no resume.
          expect(await entry(instance)).toMatchObject({ state: "interrupted", reason: "time_limit_reached", canResume: false,
            cost: { incurredUSDC: "3", reservedUSDC: "0", remainingUSDC: "0", estimated: true } });
        }
        expect(await instance.start({ handle, jobId }, host)).toMatchObject({ status: "existing", state: "interrupted" });
      }
      expect(executor.contexts).toHaveLength(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("reads a start cut off by a restart as interrupted, and a failed start as failed, without calling the executor", async () => {
    let fail = true;
    const executor = fakeExecutor({ fail: () => fail });
    const { service, restart, recommendations } = await setup(executor.factory);
    try {
      expect(await service.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "existing", state: "failed" });
      expect(await entry(restart())).toMatchObject({ state: "failed", reason: "start_failed", canResume: true, agentId: null, cost: { incurredUSDC: "0", estimated: false } });
      // A claim left in `starting` by a daemon that stopped mid-start.
      const claims = new ClaimStore(researchRoot(handle));
      const claim = (await claims.list())[0]!;
      await claims.update(claim, { state: "starting", error: null });
      fail = false;
      const fresh = restart();
      // The cut-off start may already have created an agent and spent, so its whole reservation counts and nothing is left.
      expect(await entry(fresh)).toMatchObject({ state: "interrupted", reason: "start_unconfirmed", canResume: false, agentId: null,
        cost: { capUSDC: "3", incurredUSDC: "3", reservedUSDC: "0", remainingUSDC: "0", estimated: true },
        attempts: [{ number: 1, incurredUSDC: "3", estimated: true }] });
      expect(await fresh.resume({ handle, claimKey: claim.claimKey }, fakeHost().host)).toMatchObject({ status: "limit_reached", limit: "cost" });
      expect(await fresh.start({ handle, jobId }, fakeHost().host)).toMatchObject({ status: "existing", state: "interrupted" });
      expect(executor.contexts).toHaveLength(1);
    } finally { recommendations.stop(); }
  });
});

describe("resume", () => {
  it("starts a new attempt with a new attemptId once, however often it is pressed, and shows every attempt's cost", async () => {
    let fail = true;
    const executor = fakeExecutor({ fail: () => fail });
    const { service, recommendations, clock, market, requestsAfterCollect } = await setup(executor.factory);
    const { host, create } = fakeHost();
    try {
      await service.start({ handle, jobId }, host);
      const failed = await entry(service);
      fail = false;
      clock.at = T0 + minutes(10);
      const answers = await Promise.all(Array.from({ length: 4 }, () => service.resume({ handle, claimKey: failed.claimKey }, host)));
      expect(answers.filter((answer) => answer.status === "resumed")).toHaveLength(1);
      expect(answers.every((answer) => ["resumed", "existing", "not_resumable"].includes(answer.status))).toBe(true);
      expect(executor.contexts).toHaveLength(2);
      expect(create).toHaveBeenCalledTimes(1);
      const second = executor.contexts[1]!;
      expect(second.attemptId).not.toBe(executor.contexts[0]!.attemptId);
      expect(second.attemptId).toBe(attemptIdOf(failed.claimKey, 2));
      expect(second.bundleHash).toBe(failed.bundleHash);

      const resumed = await entry(service);
      expect(resumed).toMatchObject({
        state: "running", attemptNumber: 2, attemptId: second.attemptId, agentId: "agent-1", startedAt: "2026-12-07T01:10:00.000Z",
        // The failed start used its time until it was recorded, so the hard stop stays inside the original 120 minutes.
        deadlineAt: "2026-12-07T03:10:00.000Z",
        cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "3", remainingUSDC: "0" },
        attempts: [
          { number: 1, state: "failed", agentId: null, incurredUSDC: "0", estimated: false, minutesUsed: 0 },
          { number: 2, state: "running", agentId: "agent-1", incurredUSDC: "0", minutesUsed: null },
        ],
      });
      // An old attempt's result is told apart from a foreign one and never registered for the new attempt.
      await writeReturned(second, RESULT_FILE, resultDocument(executor.contexts[0]!));
      expect(await entry(service)).toMatchObject({ state: "running", result: null, rejection: { code: "stale_previous_attempt", detail: "이전 시도 1의 파일 — 현재 시도 결과 아님" } });
      await writeReturned(second, RESULT_FILE, resultDocument({ ...second, attemptId: "9".repeat(32) }));
      expect((await entry(service)).rejection).toMatchObject({ code: "attempt_mismatch", detail: "attemptId가 현재 시도와 다름" });
      expect(market.calls.length).toBe(requestsAfterCollect);
      expect(market.posts()).toBe(0);
    } finally { recommendations.stop(); }
  });

  it("carries the cost of an interrupted attempt and refuses to resume once the cap or the 120 minutes are used up", async () => {
    const executor = fakeExecutor();
    const { service, recommendations, clock } = await setup(executor.factory);
    const host = fakeHost().host;
    try {
      await service.start({ handle, jobId }, host);
      const claimKey = executor.contexts[0]!.claimKey;
      clock.at = T0 + minutes(30);
      const claims = new ClaimStore(researchRoot(handle));
      // The agent ran and its process ended without a result: what it spent is unknown, so the reservation counts.
      await claims.update((await claims.read(claimKey))!, { state: "interrupted" });
      expect(await entry(service)).toMatchObject({ canResume: false, cost: { incurredUSDC: "3", remainingUSDC: "0", estimated: true } });
      const interrupted = await service.resume({ handle, claimKey }, host);
      expect(interrupted).toMatchObject({ status: "limit_reached", limit: "cost", entry: { cost: { incurredUSDC: "3", remainingUSDC: "0", estimated: true } } });
      clock.at = T0 + minutes(121);
      await claims.update((await claims.read(claimKey))!, { state: "running" });
      expect(await service.resume({ handle, claimKey }, host)).toMatchObject({ status: "limit_reached", limit: "time", entry: { state: "interrupted", reason: "time_limit_reached" } });
      expect(executor.contexts).toHaveLength(1);
    } finally { recommendations.stop(); }
  });

  it("resumes with the cost already counted and a cap worked out again from today's budget, never above the first", async () => {
    const executor = fakeExecutor();
    const { service, recommendations, clock } = await setup(executor.factory);
    const host = fakeHost().host;
    try {
      await service.start({ handle, jobId }, host);
      const claimKey = executor.contexts[0]!.claimKey;
      const claims = new ClaimStore(researchRoot(handle));
      // An attempt that held only part of the cap ended without a result: that part counts in full.
      await claims.update((await claims.read(claimKey))!, { state: "interrupted", cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "1", remainingUSDC: "2" } });
      clock.at = T0 + minutes(20);
      expect(await entry(service)).toMatchObject({ canResume: true, cost: { capUSDC: "3", incurredUSDC: "1", reservedUSDC: "0", remainingUSDC: "2", estimated: true } });
      // The operator lowered the budget since: the resume gets min(3, 1.5) less what was spent.
      await service.saveBudget(handle, "1.5");
      expect(await service.resume({ handle, claimKey }, host)).toMatchObject({ status: "resumed", entry: {
        state: "running", attemptNumber: 2, cost: { capUSDC: "1.5", incurredUSDC: "1", reservedUSDC: "0.5", remainingUSDC: "0", estimated: true },
        attempts: [{ number: 1, state: "interrupted", incurredUSDC: "1", estimated: true, minutesUsed: 20 }, { number: 2, state: "running", reservedUSDC: "0.5" }],
      } });
      expect(executor.contexts).toHaveLength(2);
    } finally { recommendations.stop(); }
  });

  it("hands a resumed attempt only the cost and minutes left, with the deadline and earlier usage, and leaves the bundle as it was", async () => {
    const executor = fakeExecutor();
    const { service, recommendations, clock } = await setup(executor.factory);
    const host = fakeHost().host;
    try {
      await service.start({ handle, jobId }, host);
      const claimKey = executor.contexts[0]!.claimKey;
      expect(executor.contexts[0]!.limits).toEqual({
        remainingUSDC: "3", remainingMinutes: 120, deadlineAt: new Date(T0 + minutes(120)).toISOString(), used: { costUSDC: "0", minutes: 0 },
      });
      const claims = new ClaimStore(researchRoot(handle));
      // The first attempt stopped after 20 minutes having spent 1 USDC of its 3 USDC cap.
      await claims.update((await claims.read(claimKey))!, { state: "interrupted", cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "1", remainingUSDC: "2" } });
      clock.at = T0 + minutes(20);
      await service.saveBudget(handle, "1.5");
      expect(await service.resume({ handle, claimKey }, host)).toMatchObject({ status: "resumed" });
      expect(executor.contexts).toHaveLength(2);
      // The executor enforces these, not the bundle's original 3 USDC and 120 minutes.
      expect(executor.contexts[1]!.limits).toEqual({
        remainingUSDC: "0.5", remainingMinutes: 100, deadlineAt: new Date(T0 + minutes(120)).toISOString(), used: { costUSDC: "1", minutes: 20 },
      });
      expect(executor.bundles[1]).toEqual(executor.bundles[0]);
      expect(executor.bundles[1]!.limits).toMatchObject({ costCapUSDC: "3", wallClockMinutes: 120 });
    } finally { recommendations.stop(); }
  });

  it("does not resume once the budget is cleared, since there is no cap to spend from", async () => {
    let fail = true;
    const executor = fakeExecutor({ fail: () => fail });
    const { service, recommendations } = await setup(executor.factory);
    const host = fakeHost().host;
    try {
      await service.start({ handle, jobId }, host);
      fail = false;
      await service.saveBudget(handle, null);
      expect(await service.resume({ handle, claimKey: executor.contexts[0]!.claimKey }, host)).toMatchObject({ status: "limit_reached", limit: "cost" });
      expect(executor.contexts).toHaveLength(1);
    } finally { recommendations.stop(); }
  });

  it("resumes past an attempt marker a cut-off resume left without recording its attempt", async () => {
    let fail = true;
    const executor = fakeExecutor({ fail: () => fail });
    const { service, restart, recommendations } = await setup(executor.factory);
    const { host, create } = fakeHost();
    try {
      await service.start({ handle, jobId }, host);
      const claimKey = executor.contexts[0]!.claimKey;
      fail = false;
      // A resume that took the marker and stopped before writing the claim.
      expect(await new ClaimStore(researchRoot(handle)).takeAttempt(claimKey, 2)).toBe(true);
      expect(await restart().resume({ handle, claimKey }, host)).toMatchObject({ status: "resumed", entry: { attemptNumber: 2, state: "running" } });
      expect(executor.contexts).toHaveLength(2);
      expect(create).toHaveBeenCalledTimes(1);
    } finally { recommendations.stop(); }
  });

  it("registers a valid result the interrupted attempt left instead of resuming, and leaves running research alone", async () => {
    const executor = fakeExecutor();
    const { service, recommendations, clock } = await setup(executor.factory);
    const host = fakeHost().host;
    try {
      await service.start({ handle, jobId }, host);
      const context = executor.contexts[0]!;
      expect(await service.resume({ handle, claimKey: context.claimKey }, host)).toMatchObject({ status: "not_resumable", entry: { state: "running" } });
      clock.at = T0 + minutes(125);
      await writeReturned(context, RESULT_FILE, resultDocument(context, { status: "partial", proposalDraft: null }));
      expect(await service.resume({ handle, claimKey: context.claimKey }, host)).toMatchObject({ status: "registered", entry: { state: "result", result: { status: "partial" } } });
      expect(await service.resume({ handle, claimKey: context.claimKey }, host)).toMatchObject({ status: "not_resumable" });
      expect(await service.resume({ handle, claimKey: "0".repeat(64) }, host)).toEqual({ status: "not_found" });
      expect(await service.resume({ handle: "nobody", claimKey: context.claimKey }, host)).toEqual({ status: "unknown-profile" });
      expect(executor.contexts).toHaveLength(1);
    } finally { recommendations.stop(); }
  });

  it("does not resume while the executor no longer enforces every safeguard", async () => {
    let fail = true;
    const executor = fakeExecutor({ fail: () => fail });
    const { service, recommendations } = await setup(executor.factory);
    const { host, create } = fakeHost();
    try {
      await service.start({ handle, jobId }, host);
      const claimKey = executor.contexts[0]!.claimKey;
      fail = false;
      executor.enforce(SAFEGUARDS.filter((id) => id !== "no_write_credentials"));
      expect(await service.resume({ handle, claimKey }, host)).toMatchObject({ status: "blocked_capability", missing: ["no_write_credentials"], entry: { state: "failed", attemptNumber: 1 } });
      expect(executor.contexts).toHaveLength(1);
      expect(create).not.toHaveBeenCalled();
      expect((await entry(service)).attemptNumber).toBe(1);
    } finally { recommendations.stop(); }
  });
});

describe("status read", () => {
  it("lists nothing for a profile with no research and answers unknown-profile for an unknown handle", async () => {
    const { service, recommendations, market, requestsAfterCollect } = await setup(fakeExecutor().factory);
    try {
      expect(await service.status({ handle })).toEqual({ status: "ok", policy: { wallClockMinutes: 120, checkpointMinutes: 60, extendable: false, maxResultBytes: RESULT_POLICY.maxBytes }, entries: [] });
      expect(await service.status({ handle: "nobody" })).toEqual({ status: "unknown-profile" });
      expect(market.calls.length).toBe(requestsAfterCollect);
    } finally { recommendations.stop(); }
  });
});

describe("attempt limits", () => {
  const past = (incurredUSDC: string, minutesUsed: number) => ({ attemptId: "a", number: 1, state: "interrupted" as const, reason: "start_unconfirmed" as const, agentId: null, startedAt: "2026-12-07T01:00:00.000Z", endedAt: "2026-12-07T01:20:00.000Z",
    reservedUSDC: incurredUSDC, incurredUSDC, estimated: true, minutesUsed });
  const caps = { costCapUSDC: "3", wallClockMinutes: 120 };
  const cost = (reservedUSDC: string) => ({ capUSDC: "3", incurredUSDC: "0", reservedUSDC, remainingUSDC: "0" });

  it("never hands out more than the bundle's cap less what earlier attempts counted", () => {
    expect(attemptLimits({ attemptStartedAt: "2026-12-07T02:00:00.000Z", previous: [past("2.5", 30)], cost: cost("3") }, caps)).toEqual({
      remainingUSDC: "0.5", remainingMinutes: 90, deadlineAt: "2026-12-07T03:30:00.000Z", used: { costUSDC: "2.5", minutes: 30 },
    });
  });

  it("refuses a start with no cost or no minutes left", () => {
    expect(attemptLimits({ attemptStartedAt: "2026-12-07T02:00:00.000Z", previous: [past("3", 20)], cost: cost("1") }, caps)).toBeNull();
    expect(attemptLimits({ attemptStartedAt: "2026-12-07T02:00:00.000Z", previous: [], cost: cost("0") }, caps)).toBeNull();
    expect(attemptLimits({ attemptStartedAt: "2026-12-07T03:00:00.000Z", previous: [past("1", 120)], cost: cost("1") }, caps)).toBeNull();
  });
});
