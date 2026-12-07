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
import { ApprovalLedger, LEDGER_FILE, type LedgerHooks } from "./ledger";
import { currentInputsOf } from "./current";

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
async function setup(options: { status?: string; ledgerHooks?: LedgerHooks } = {}) {
  const board = fakeMarket([{ body: { jobs: [job(1), job(2), job(3)] } }, { body: { jobs: [] } }]);
  const values: Settings = configSchema.parse({ enabled: false, handle });
  const rates = { values: economicsSchema.parse({ hourlyRate: "20", costTableVersion: "t1" }) };
  const economics = { read: async () => ({ status: "ready", values: rates.values }) };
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
  const make = () => approvalService({
    async profile(name) { return name === handle ? { binding: () => binding, market: () => jobReader() } : null; },
    research: (name, claimKey) => research.registered(name, claimKey),
    inputs: (name) => currentInputsOf(recommendationRoot(name), economics),
    now: () => new Date(clock.at),
    ...(options.ledgerHooks ? { ledgerHooks: options.ledgerHooks } : {}),
  });
  const service = make();
  return {
    service, board, recommendations, claimKey: context.claimKey, create, clock, rates,
    /** A new service over the same plugin-data, as after a daemon restart. */
    restart: make,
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

// ---- market.approval.approve (#77) ----

const MINUTE = 60_000;
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const approver = { serverId: "host-1", connectionId: "conn-1" };
const ledgerPath = () => join(approvalRoot(handle), "ledger", LEDGER_FILE);
const ledgerText = () => readFile(ledgerPath(), "utf8").catch(() => "");
const ledgerEvents = async () => (await ledgerText()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

/** A market that answers every job GET with the current job and records each request. */
function liveMarket(initial: Record<string, unknown>) {
  const state = { job: initial };
  const calls: { method: string; url: string }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(url) });
    return new Response(JSON.stringify(state.job), { status: 200 });
  }) as typeof fetch;
  return { state, request, calls, posts: () => calls.filter((call) => call.method !== "GET").length };
}

type Prepared = Extract<Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["service"]["prepare"]>>, { status: "prepared" }>;
function prepared(output: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["service"]["prepare"]>>): Prepared {
  if (output.status !== "prepared") throw new Error(JSON.stringify(output));
  return output;
}
const approveInput = (from: Prepared, patch: Record<string, unknown> = {}) => ({
  handle, approvalId: from.approvalId, revision: from.revision, payloadHash: from.payloadHash, nonce: from.nonce.value,
  amount: "30", principalHandle: "@illuwa-agent", approver, ...patch,
});

describe("market.approval.approve", () => {
  it("records one approval only with the issued nonce and the exact re-typed values, append-only in plugin-data", async () => {
    const context = await setup();
    try {
      const market = liveMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      const first = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(first).toMatchObject({ approval: null, ledgerReadable: true, nonce: { expiresAt: iso(10 * MINUTE) } });

      // Neither a re-typed value that is not exactly the stored one, nor a hash or flag in place of the nonce, approves.
      expect(await context.service.approve(approveInput(first, { amount: "30.0" }))).toMatchObject({ status: "refused", reasons: [{ code: "amount_mismatch" }], nonceConsumed: false });
      expect(await context.service.approve(approveInput(first, { principalHandle: "@other" }))).toMatchObject({ status: "refused", reasons: [{ code: "handle_mismatch" }], nonceConsumed: false });
      expect(await context.service.approve(approveInput(first, { nonce: first.payloadHash }))).toMatchObject({ status: "refused", reasons: [{ code: "nonce_unknown" }] });
      expect(await context.service.approve(approveInput(first, { nonce: "" }))).toMatchObject({ status: "refused", reasons: [{ code: "nonce_unknown" }] });
      expect(await context.service.approve(approveInput(first, { approver: { serverId: "host 1", connectionId: "conn-1" } }))).toMatchObject({ reasons: [{ code: "approver_invalid" }] });
      expect(await ledgerText()).toBe("");

      // A double click: the nonce records once, the second call is refused.
      const [one, two] = await Promise.all([context.service.approve(approveInput(first)), context.service.approve(approveInput(first))]);
      expect(one).toMatchObject({ status: "approved", created: true, approval: {
        state: "approved", revision: 1, payloadHash: first.payloadHash, approvedAt: iso(0), expiresAt: iso(10 * MINUTE), expiresBy: "ttl", approverId: "host-1/conn-1", staleReasons: [],
      } });
      expect(two).toMatchObject({ status: "refused", reasons: [{ code: "nonce_used" }] });
      expect(await context.service.approve(approveInput(first))).toMatchObject({ status: "refused", reasons: [{ code: "nonce_used" }] });

      const events = await ledgerEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        approvalId: first.approvalId, revision: 1, payloadHash: first.payloadHash, evidenceHash: first.snapshots.evidenceSha256,
        approverId: "host-1/conn-1", approver: { serverId: "host-1", connectionId: "conn-1", verification: "client-supplied" },
        approvedAt: iso(0), expiresAt: iso(10 * MINUTE), nonce: first.nonce.value, policyVersion: "approved-bid-v1+approval-record-v1",
        principal: { agentId: AGENT, credentialBindingId: verified.credentialBindingId, bindingVerifiedAt: T0 },
      });
      expect(events[0]!.eventId).toMatch(/^[0-9a-f-]{36}$/);
      expect(events[0]!.eventId).not.toBe(first.approvalId);
      const afterFirst = await ledgerText();

      // A restarted daemon knows none of the earlier nonces.
      expect(await context.restart().approve(approveInput(first))).toMatchObject({ status: "refused", reasons: [{ code: "nonce_unknown" }] });

      // Re-entering the unchanged screen shows the same approval and records nothing new.
      context.clock.at += MINUTE;
      const again = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(again).toMatchObject({ created: false, revision: 1, approval: { state: "approved", eventId: events[0]!.eventId } });
      expect(again.nonce.value).not.toBe(first.nonce.value);
      expect(await context.service.approve(approveInput(again))).toMatchObject({ status: "approved", created: false, approval: { eventId: events[0]!.eventId } });
      expect(await ledgerText()).toBe(afterFirst);

      // Once expired, the same revision needs and gets a new approval event; the first line stays as it was.
      context.clock.at = T0 + 10 * MINUTE;
      const expired = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(expired.approval).toMatchObject({ state: "expired" });
      expect(await context.service.approve(approveInput(expired))).toMatchObject({ status: "approved", created: true, approval: { expiresAt: iso(20 * MINUTE) } });
      const finalText = await ledgerText();
      expect(finalText.startsWith(afterFirst)).toBe(true);
      expect(await new ApprovalLedger(join(approvalRoot(handle), "ledger")).read()).toHaveLength(2);

      // No secret of any kind reached the ledger.
      for (const secret of [TOKEN, sha256(TOKEN), sha256Text(TOKEN), "Bearer"]) expect(finalText).not.toContain(secret);
      expect(finalText.toLowerCase()).not.toMatch(/authorization|cookie|token/);

      expect(market.calls.every((call) => call.method === "GET" && call.url.endsWith(`/jobs/${jobId}`))).toBe(true);
      expect(market.posts()).toBe(0);
      expect(context.board.posts()).toBe(0);
      expect(context.create).not.toHaveBeenCalled();
    } finally { context.recommendations.stop(); }
  });

  it("expires at the entries close or the quote validUntil when earlier, and approves nothing while a stated time is unreadable", async () => {
    const context = await setup();
    try {
      const market = liveMarket(job(3));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      // The fixture job states no entries close: that is no bound, so the approval lasts the 10 minutes.
      const open = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(open.preview.entriesCloseAt).toBeNull();
      expect(await context.service.approve(approveInput(open))).toMatchObject({ status: "approved", created: true, approval: { expiresAt: iso(10 * MINUTE), expiresBy: "ttl" } });
      expect(await ledgerEvents()).toHaveLength(1);

      // A stated entries close that is not an absolute time cannot bound the approval: nothing is recorded.
      market.state.job = job(3, { entriesCloseAt: "2026-12-07T01:30:00" });
      const unreadable = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(await context.service.approve(approveInput(unreadable))).toMatchObject({ status: "refused", reasons: [{ code: "deadline_unknown" }], nonceConsumed: true });
      expect(await ledgerEvents()).toHaveLength(1);

      market.state.job = job(3, { entriesCloseAt: iso(4 * MINUTE) });
      const closing = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(closing.revision).toBe(3);
      expect(await context.service.approve(approveInput(closing))).toMatchObject({ status: "approved", approval: { expiresAt: iso(4 * MINUTE), expiresBy: "entries_close" } });

      market.state.job = job(3, { entriesCloseAt: iso(60 * MINUTE), jobKind: "quote" });
      const quote = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms: { ...terms, validUntil: iso(3 * MINUTE) } }));
      expect(await context.service.approve(approveInput(quote))).toMatchObject({ status: "approved", approval: { expiresAt: iso(3 * MINUTE), expiresBy: "quote_valid_until" } });

      // The entries closed between preparation and approval.
      market.state.job = job(3, { entriesCloseAt: iso(2 * MINUTE) });
      const late = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      context.clock.at = T0 + 2 * MINUTE;
      expect(await context.service.approve(approveInput(late))).toMatchObject({ status: "refused", reasons: [{ code: "deadline_passed" }] });
      expect(await ledgerEvents()).toHaveLength(3);
      expect(market.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("makes an approval stale after any change and never reuses it", async () => {
    const context = await setup();
    try {
      const market = liveMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      const r1 = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(await context.service.approve(approveInput(r1))).toMatchObject({ status: "approved", created: true });

      // An SLA change is a new revision; the approval of revision 1 is stale and is not carried over.
      const r2 = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms: { ...terms, slaSeconds: 90_000 } }));
      expect(r2).toMatchObject({ revision: 2, created: true, approval: { revision: 1, state: "stale", staleReasons: ["revision_changed"] } });
      // A nonce of revision 3 cannot approve revision 2, and the screen of revision 2 lost its nonce to the newer one.
      const stale = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(stale.revision).toBe(3);
      expect(await context.service.approve(approveInput(r2, { nonce: stale.nonce.value }))).toMatchObject({ reasons: [{ code: "nonce_mismatch" }] });
      expect(await context.service.approve(approveInput(r2))).toMatchObject({ status: "refused", reasons: [{ code: "nonce_superseded" }], nonceConsumed: false });

      // The job changed on the market after preparation: the fresh GET builds another payload.
      market.state.job = job(3, { entriesCloseAt: iso(120 * MINUTE), description: "바뀐 공고 원문" });
      expect(await context.service.approve(approveInput(stale))).toMatchObject({ status: "refused", reasons: [{ code: "payload_changed" }], nonceConsumed: true });

      // A key rotation gives a new credentialBindingId: a new revision, and the old approval is stale for both.
      const rotated = { ...verified, credentialBindingId: "44444444-4444-4444-8444-444444444444", verifiedAt: T0 + 1 };
      context.setBinding(rotated);
      const r4 = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(r4).toMatchObject({ revision: 4, approval: { revision: 1, state: "stale", staleReasons: ["revision_changed", "credential_changed"] } });
      expect(await context.service.approve(approveInput(r4))).toMatchObject({ status: "approved", created: true });

      // The identity needs a check: nothing is prepared or approved; a nonce issued before cannot be used either.
      const pending = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      context.setBinding({ ...rotated, status: "needs-check", reason: "evidence-mismatch", agentId: null, handle: null, verifiedAt: null });
      expect(await context.service.prepare({ handle, claimKey: context.claimKey, terms })).toMatchObject({ status: "refused", reasons: [{ code: "identity_needs_check" }] });
      expect(await context.service.approve(approveInput(pending))).toMatchObject({ status: "refused", reasons: [{ code: "identity_needs_check" }] });

      // Verified again under the same id: the payload is unchanged, but the earlier approval stays stale.
      context.setBinding({ ...rotated, verifiedAt: T0 + 2 });
      const back = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(back).toMatchObject({ revision: 4, created: false, approval: { revision: 4, state: "stale", staleReasons: ["credential_changed"] } });

      // A damaged latest revision is never approved.
      const path = join(approvalRoot(handle), "candidates", sha256(jobId), "4.json");
      await writeFile(path, (await readFile(path, "utf8")).replace("합성 제안서", "바꾼 제안서"));
      expect(await context.service.approve(approveInput(back))).toMatchObject({ status: "refused", reasons: [{ code: "candidate_store_corrupt" }] });

      expect((await ledgerEvents()).map((event) => event.revision)).toEqual([1, 4]);
      expect(market.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("approves nothing once the rate settings, the Myself list or the operator inputs changed after the research (PR #80, S1)", async () => {
    const context = await setup();
    try {
      const market = liveMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      const before = context.rates.values;

      // The stale check reads plugin-data only: a refused approval makes no job GET.
      const refusedWith = async (code: string) => {
        const r = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
        const reads = market.calls.length;
        expect(await context.service.approve(approveInput(r))).toMatchObject({ status: "refused", reasons: [{ code }], nonceConsumed: true });
        expect(market.calls.length).toBe(reads);
      };

      // A raised hourly rate is a new cost table: the research's settings hash no longer holds.
      context.rates.values = { ...before, hourlyRate: "40" };
      await refusedWith("settings_changed");
      context.rates.values = before;

      // A new inputs revision, here a raised cost estimate.
      await context.recommendations.saveInputs({ handle, baseRevision: 1, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed",
        costs: [{ id: "work", kind: "time", phase: "post_award", low: "1", base: "1", high: "2" }] }) } });
      await refusedWith("inputs_changed");

      // An added Myself commitment is named apart from the revision it came with.
      await context.recommendations.saveInputs({ handle, baseRevision: 2, myself: { commitments: [{ id: "m1", label: "", hours: "30", containerUnits: null }], complete: true } });
      await refusedWith("myself_changed");

      expect(await ledgerText()).toBe("");
      expect(market.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("treats a daemon restart's identity re-check as a new generation: the earlier approval is stale", async () => {
    const context = await setup();
    try {
      const market = liveMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      const before = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(await context.service.approve(approveInput(before))).toMatchObject({ status: "approved", created: true });

      // The restarted daemon re-checks the binding: same key and agent, a new verifiedAt.
      context.setBinding({ ...verified, verifiedAt: T0 + MINUTE });
      const restarted = context.restart();
      const after = prepared(await restarted.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(after).toMatchObject({ revision: 1, created: false, approval: { state: "stale", staleReasons: ["credential_changed"] } });
      expect(await restarted.approve(approveInput(after))).toMatchObject({ status: "approved", created: true });
      expect(await ledgerEvents()).toHaveLength(2);
      expect(market.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });

  it("keeps every existing record when the ledger write fails, and refuses to append to a damaged ledger", async () => {
    const fault = { on: false };
    const context = await setup({ ledgerHooks: { async beforeCommit() { if (fault.on) throw new Error("injected write failure"); } } });
    try {
      const market = liveMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
      context.setReader(async () => new MarketClient(TOKEN, market.request));
      expect(await context.service.approve(approveInput(prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }))))).toMatchObject({ status: "approved" });
      const before = await ledgerText();

      fault.on = true;
      context.clock.at = T0 + 11 * MINUTE;
      const retry = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(await context.service.approve(approveInput(retry))).toMatchObject({ status: "refused", reasons: [{ code: "ledger_write_failed" }], nonceConsumed: true });
      expect(await ledgerText()).toBe(before);
      expect(await new ApprovalLedger(join(approvalRoot(handle), "ledger")).read()).toHaveLength(1);
      expect((await readdir(join(approvalRoot(handle), "ledger"))).sort()).toEqual([LEDGER_FILE]);

      fault.on = false;
      const damaged = `${before}{"schema":"approval-ledger-v1"`;
      await writeFile(ledgerPath(), damaged);
      const blocked = prepared(await context.service.prepare({ handle, claimKey: context.claimKey, terms }));
      expect(blocked).toMatchObject({ ledgerReadable: false, approval: null });
      const corrupt = await context.service.approve(approveInput(blocked));
      expect(corrupt).toMatchObject({ status: "refused", reasons: [{ code: "ledger_corrupt" }] });
      // The refusal names the file relative to PASEO_HOME, the damaged line and the recovery steps.
      const detail = corrupt.status === "refused" ? corrupt.reasons[0]!.detail : "";
      expect(detail).toContain(`plugin-data/near-market/approval/${sha256(handle)}/ledger/approvals.jsonl의 2번째 줄`);
      expect(detail).toContain("approvals.jsonl.corrupt-<시각>");
      expect(await ledgerText()).toBe(damaged);
      expect(market.posts()).toBe(0);
    } finally { context.recommendations.stop(); }
  });
});
