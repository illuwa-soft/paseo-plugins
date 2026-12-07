import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema, type Settings } from "../../shared/contracts";
import { economicsSchema, jobInputsEdit } from "../../shared/economics";
import { CRITERIA_NOTE_ID, CRITERIA_SECTION, REFERENCE_NOTE_ID, SAFEGUARDS } from "../../shared/research";
import { RESULT_FILE } from "../../shared/research-status";
import type { Host } from "../agent";
import type { BindingRecord } from "../binding";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient, TokenInvalid, VaultLocked } from "../market-client";
import { sha256 } from "../recommend/canonical";
import { startRecommendations } from "../recommend/service";
import { recommendationRoot } from "../recommend/store";
import type { StoredBundle } from "../research/bundle";
import type { ExecutorFactory } from "../research/executor";
import { resultHashOf } from "../research/result";
import { researchService } from "../research/service";
import { CRITERIA_SNAPSHOT_FILE, CRITERIA_SNAPSHOT_SCHEMA } from "../research/snapshot";
import { researchRoot } from "../research/store";
import { approvalService, type JobReader } from "./service";
import { approvalIdOf, approvalRoot, CandidateStore } from "./store";
import { sha256Text } from "./payload";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-approval-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
const jobId = job(3).jobId as string;
const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const AGENT = "11111111-1111-4111-8111-111111111111";
const PROPOSAL = "합성 제안서 초안\r\n  들여쓴 줄  끝\n\u{1F680} café";

const verified: BindingRecord = {
  version: 1, account: handle, credentialBindingId: "22222222-2222-4222-8222-222222222222", status: "verified", reason: null, trigger: "first-check",
  agentId: AGENT, handle: "illuwa-agent", evidence: [], verifiedAt: T0, checkedAt: T0, boundAgentId: AGENT, boundHandle: "illuwa-agent",
};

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

/**
 * A profile with a registered ready_draft result, built through the real recommendation and
 * research services on a temporary PASEO_HOME. The research executor is a fake and never creates an agent.
 */
async function setup(options: { status?: string } = {}) {
  const board = fakeMarket([{ body: { jobs: [job(1), job(2), job(3)] } }, { body: { jobs: [] } }]);
  const values: Settings = configSchema.parse({ enabled: false, handle });
  const economicsValues = economicsSchema.parse({ hourlyRate: "20", costTableVersion: "t1" });
  const economics = { read: async () => ({ status: "ready", values: economicsValues }) };
  const recommendations = startRecommendations({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} },
    { board: async () => new MarketClient(TOKEN, board.request), root: recommendationRoot, now: () => new Date(), economics, workload: async () => null });
  await recommendations.refresh(handle);
  await recommendations.saveInputs({ handle, baseRevision: 0, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed", costs: [] }) } });
  await mkdir(researchRoot(handle), { recursive: true });
  await writeFile(join(researchRoot(handle), CRITERIA_SNAPSHOT_FILE), JSON.stringify(snapshot()));

  const contexts: { claimKey: string; attemptId: string; bundleHash: string }[] = [];
  const executor: ExecutorFactory = () => ({
    async capabilities() { return Object.fromEntries(SAFEGUARDS.map((id) => [id, true])); },
    async start(bundle, context) { contexts.push({ ...context, bundleHash: (bundle as StoredBundle).bundleHash }); return { agentId: "research-agent" }; },
  });
  const research = researchService({
    async recommendations(name) { return (await recommendations.read({ handle: name })).profiles.find((entry) => entry.handle === name) ?? null; },
    runRoot: recommendationRoot, economics, workspace: async () => "workspace-1", executor, now: () => new Date(T0),
  });
  await research.saveBudget(handle, "40");
  const create = vi.fn();
  expect(await research.start({ handle, jobId }, { agents: { create } } as unknown as Host)).toMatchObject({ status: "started" });
  const context = contexts[0]!;
  const document = {
    schema: "research-result-v1", requestId: context.claimKey, attemptId: context.attemptId, inputHash: context.bundleHash,
    commit: "a".repeat(40), scope: null, status: options.status ?? "ready_draft",
    proposalDraft: { text: PROPOSAL, checks: [{ rule: "6000자 이하", ok: true, detail: null }] },
    evidence: [], checkedAndFine: [], rejectedHypotheses: [],
    cost: { incurred: "1.25", reserved: "0", remaining: "1.75", low: null, base: null, high: null, units: "USDC", rateVersion: "t1" },
    netLow: "20", netBase: "25", netHigh: "27.5", checkpoint: null, unknowns: ["나머지 1건"], nextEvidence: [],
  };
  const directory = join(researchRoot(handle), "results", context.claimKey);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, RESULT_FILE), JSON.stringify({ ...document, resultHash: resultHashOf(document) }));

  let binding: BindingRecord | null = verified;
  // Each test sets its own reader and asserts on that reader's recorded calls.
  let jobReader: () => Promise<JobReader> = async () => { throw new Error("no reader set"); };
  const clock = { at: T0 };
  const service = approvalService({
    async profile(name) { return name === handle ? { binding: () => binding, market: () => jobReader() } : null; },
    research: (name, claimKey) => research.registered(name, claimKey),
    now: () => new Date(clock.at),
  });
  return {
    service, board, recommendations, claimKey: context.claimKey, create, clock,
    setBinding(value: BindingRecord | null) { binding = value; },
    setReader(reader: () => Promise<JobReader>) { jobReader = reader; },
  };
}

const terms = { slaSeconds: 86_400, verifiableOffered: false };

async function files(): Promise<string[]> {
  const root = join(approvalRoot(handle), "candidates", sha256(jobId));
  return readdir(root).catch(() => []);
}

describe("market.approval.prepare", () => {
  it("writes an immutable candidate revision from a GET only, and reads it back from plugin-data", async () => {
    const context = await setup();
    try {
      // The second read differs only in volatile fields; the third changes the job's description.
      const reader = fakeMarket([{ body: job(3) }, { body: job(3, { updatedAt: "2026-12-07T05:00:00Z", currentMaxSlots: 3 }) },
        { body: job(3, { description: "바뀐 공고 원문" }) }]);
      context.setReader(async () => new MarketClient(TOKEN, reader.request));

      const first = await context.service.prepare({ handle, claimKey: context.claimKey, terms });
      if (first.status !== "prepared") throw new Error(JSON.stringify(first));
      expect(first).toMatchObject({ revision: 1, created: true, approvalId: approvalIdOf(handle, jobId), request: { method: "POST", path: `jobs/${jobId}/bids` } });
      expect(first.preview.proposal).toBe(PROPOSAL);
      expect(first.preview).toMatchObject({ amount: "30", fee: "1.5", payout: "28.5", principal: { agentId: AGENT, credentialBindingId: verified.credentialBindingId } });

      const stored = await new CandidateStore(approvalRoot(handle)).read(jobId, 1);
      expect(stored.payloadHash).toBe(first.payloadHash);
      expect(JSON.parse(stored.wireBody).proposal).toBe(PROPOSAL);
      expect(sha256Text(stored.wireBody)).toBe(first.request.bodySha256);
      const raw = JSON.parse(await readFile(join(approvalRoot(handle), "candidates", sha256(jobId), "1.json"), "utf8"));
      expect(raw.content.research.inputHash).toMatch(/^[0-9a-f]{64}$/);
      expect(raw.content.principal.credentialBindingId).toBe(verified.credentialBindingId);
      expect(raw.jobRawSha256).toBe(sha256Text(JSON.stringify(job(3))));
      expect(raw.wireBody).toBe(stored.wireBody);

      // A minute later, with only volatile job fields changed: no new revision.
      context.clock.at += 60_000;
      const again = await context.service.prepare({ handle, claimKey: context.claimKey, terms });
      expect(again).toMatchObject({ status: "prepared", revision: 1, created: false, payloadHash: first.payloadHash, preparedAt: first.preparedAt });

      // The job changed on the market: a new revision with another hash; revision 1 stays as it was.
      const third = await context.service.prepare({ handle, claimKey: context.claimKey, terms });
      expect(third).toMatchObject({ status: "prepared", revision: 2, created: true });
      if (third.status === "prepared") expect(third.payloadHash).not.toBe(first.payloadHash);
      expect((await new CandidateStore(approvalRoot(handle)).read(jobId, 1)).payloadHash).toBe(first.payloadHash);
      expect(await files()).toEqual(["1.json", "2.json"]);

      expect(reader.calls.map((call) => [call.method, call.url.replace(/^.*\/v1\//, "")])).toEqual(Array(3).fill(["GET", `jobs/${jobId}`]));
      expect(reader.posts()).toBe(0);
      expect(context.board.posts()).toBe(0);
      expect(context.create).not.toHaveBeenCalled();
    } finally { context.recommendations.stop(); }
  });

  it("writes nothing while the identity needs a check, and nothing for a refused term", async () => {
    const context = await setup();
    try {
      const reader = fakeMarket([{ body: job(3) }, { body: job(3) }]);
      context.setReader(async () => new MarketClient(TOKEN, reader.request));
      context.setBinding({ ...verified, status: "needs-check", reason: "evidence-mismatch" });
      expect(await context.service.prepare({ handle, claimKey: context.claimKey, terms })).toEqual({
        status: "refused", reasons: [{ code: "identity_needs_check", detail: "명의 확인 필요 (evidence-mismatch)" }],
      });
      context.setBinding(verified);
      const refused = await context.service.prepare({ handle, claimKey: context.claimKey, terms: { ...terms, asSelf: true } });
      expect(refused).toMatchObject({ status: "refused", reasons: [{ code: "principal_not_self" }] });
      expect(await files()).toEqual([]);
      expect(reader.calls).toHaveLength(2);
      expect(reader.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("classifies a job read failure with a constant text and nothing from the key or the response", async () => {
    const context = await setup();
    try {
      const details: string[] = [];
      async function attempt(reader: () => Promise<JobReader>) {
        context.setReader(reader);
        const output = await context.service.prepare({ handle, claimKey: context.claimKey, terms });
        if (output.status !== "refused" || output.reasons.length !== 1 || output.reasons[0]!.code !== "job_unavailable") throw new Error(JSON.stringify(output));
        details.push(output.reasons[0]!.detail);
      }
      const reader = fakeMarket([{ status: 503, body: { error: TOKEN } }, { body: `not json ${TOKEN}` }, { body: { title: TOKEN } }, new Error(`socket ${TOKEN}`)]);
      const client = async () => new MarketClient(TOKEN, reader.request);
      await attempt(async () => { throw new VaultLocked(); });
      await attempt(async () => { throw new TokenInvalid(); });
      await attempt(async () => { throw new Error("vault_item_unavailable"); });
      for (let index = 0; index < 4; index += 1) await attempt(client);
      expect(details).toEqual([
        "Bitwarden 보관함이 잠겨 잡을 조회하지 못했습니다",
        "Bitwarden의 에이전트 키 형식이 올바르지 않아 잡을 조회하지 않았습니다",
        "Bitwarden에서 에이전트 키 항목을 읽지 못해 잡을 조회하지 않았습니다",
        "잡 조회 HTTP 503",
        "잡 조회 응답 형식 오류(JSON이 아니거나 jobId 없음)",
        "잡 조회 응답 형식 오류(JSON이 아니거나 jobId 없음)",
        "잡 조회 실패(네트워크 또는 시간 초과)",
      ]);
      expect(details.join("\n")).not.toContain(TOKEN);
      expect(reader.posts()).toBe(0);
      expect(await files()).toEqual([]);
    } finally { context.recommendations.stop(); }
  });

  it("refuses with a structured reason when the latest revision is damaged, and keeps the file", async () => {
    const context = await setup();
    try {
      const reader = fakeMarket([{ body: job(3) }, { body: job(3, { description: "바뀐 공고 원문" }) }]);
      context.setReader(async () => new MarketClient(TOKEN, reader.request));
      expect(await context.service.prepare({ handle, claimKey: context.claimKey, terms })).toMatchObject({ status: "prepared", revision: 1 });
      const path = join(approvalRoot(handle), "candidates", sha256(jobId), "1.json");
      const original = await readFile(path, "utf8");
      const damaged = original.replace("합성 제안서", "바꾼 제안서");
      expect(damaged).not.toBe(original);
      await writeFile(path, damaged);
      expect(await context.service.prepare({ handle, claimKey: context.claimKey, terms })).toEqual({ status: "refused", reasons: [{ code: "candidate_store_corrupt",
        detail: "저장된 승인 후보 r1을 읽지 못했습니다. 파일은 그대로 두었고, 확인 전에는 새 후보를 만들지 않습니다" }] });
      expect(await files()).toEqual(["1.json"]);
      expect(await readFile(path, "utf8")).toBe(damaged);
      expect(reader.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("uses only a registered result: a partial result or an unknown claim makes no candidate", async () => {
    const context = await setup({ status: "partial" });
    try {
      const reader = fakeMarket([{ body: job(3) }]);
      context.setReader(async () => new MarketClient(TOKEN, reader.request));
      expect(await context.service.prepare({ handle, claimKey: context.claimKey, terms })).toMatchObject({ status: "refused", reasons: [{ code: "research_not_ready" }] });
      expect(await context.service.prepare({ handle, claimKey: "0".repeat(64), terms })).toEqual({ status: "refused", reasons: [{ code: "research_not_found", detail: "등록된 조사 결과가 없습니다" }] });
      expect(await context.service.prepare({ handle: "other", claimKey: context.claimKey, terms })).toEqual({ status: "unknown-profile" });
      expect(await files()).toEqual([]);
      expect(reader.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });
});
