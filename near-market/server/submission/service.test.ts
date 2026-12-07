import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema, MARKET_API_BASE, type Settings } from "../../shared/contracts";
import { economicsSchema, jobInputsEdit } from "../../shared/economics";
import { CRITERIA_NOTE_ID, CRITERIA_SECTION, REFERENCE_NOTE_ID, SAFEGUARDS } from "../../shared/research";
import { RESULT_FILE } from "../../shared/research-status";
import { submissionSettings, writeGateOf, type WriteGate } from "../../shared/submission";
import type { Host } from "../agent";
import type { BindingRecord } from "../binding";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { sha256 } from "../recommend/canonical";
import type { Workload } from "../recommend/engine";
import { startRecommendations } from "../recommend/service";
import { recommendationRoot } from "../recommend/store";
import type { StoredBundle } from "../research/bundle";
import type { ExecutorFactory } from "../research/executor";
import { resultHashOf } from "../research/result";
import { researchService } from "../research/service";
import { CRITERIA_SNAPSHOT_FILE, CRITERIA_SNAPSHOT_SCHEMA } from "../research/snapshot";
import { researchRoot } from "../research/store";
import type { RegisteredResearch } from "../approval/candidate";
import { ApprovalLedger, LEDGER_FILE, type ConsumeEvent } from "../approval/ledger";
import { sha256Text } from "../approval/payload";
import { approvalService } from "../approval/service";
import { approvalRoot, CandidateStore } from "../approval/store";
import { submissionService } from "./service";

let home: string;
const realFetch = vi.fn(async () => { throw new Error("real network is never used in tests"); });
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-submit-"));
  vi.stubEnv("PASEO_HOME", home);
  realFetch.mockClear();
  vi.stubGlobal("fetch", realFetch);
});
/** Every fake market and service a test made, to check the one-POST-per-consume invariant after it. */
const made: { posts: () => unknown[]; services: { drain(): Promise<void> }[] }[] = [];
afterEach(async () => {
  // Not one request ever reached the global fetch, so nothing could reach market.near.ai.
  expect(realFetch).not.toHaveBeenCalled();
  // Never more POSTs than consume events: each approval event allows one attempt and one POST.
  for (const entry of made.splice(0)) {
    for (const service of entry.services) await service.drain();
    const consumes = (await ledgerText()).split("\n").filter((line) => line.includes('"kind":"consume"')).length;
    expect(entry.posts().length).toBeLessThanOrEqual(consumes);
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
const jobId = job(3).jobId as string;
const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const MINUTE = 60_000;
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const AGENT = "11111111-1111-4111-8111-111111111111";
const PROPOSAL = "합성 제안서 초안\r\n  들여쓴 줄  끝\n\u{1F680} café";
const verified: BindingRecord = {
  version: 1, account: handle, credentialBindingId: "22222222-2222-4222-8222-222222222222", status: "verified", reason: null, trigger: "first-check",
  agentId: AGENT, handle: "illuwa-agent", evidence: [], verifiedAt: T0, checkedAt: T0, boundAgentId: AGENT, boundHandle: "illuwa-agent",
};
const PILOT: WriteGate = { mode: "pilot", pilotJobId: jobId };
const BID_URL = `${MARKET_API_BASE}jobs/${jobId}/bids`;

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
 * The research as if its capacity had been confirmed and its costs entered (net low `netLow`): the
 * stored bundle is left as is, only the copy handed over changes.
 */
function confirmedCapacity(research: RegisteredResearch | null, netLow: string | null): RegisteredResearch | null {
  if (!research) return null;
  const bundle = structuredClone(research.bundle);
  bundle.economics.netLow = netLow;
  bundle.capacity.capacityComplete = true;
  bundle.capacity.workload = { complete: true, reason: null, items: [{ kind: "bid", ref: "bid-old", jobId: "job-old" }] };
  const candidate = bundle.recommendation.candidate!;
  candidate.gateResults = candidate.gateResults.map((gate) => gate.id === "schedule_capacity" ? { ...gate, status: "pass", next: [] } : gate);
  return { ...research, bundle };
}

type Reply = { status: number; body: unknown } | Error;
const bidOf = (patch: Record<string, unknown> = {}) => ({
  bidId: "bid-new", jobId, bidderAgentId: AGENT, amount: "30", proposal: PROPOSAL, slaSeconds: 86_400, verifiableOffered: false, status: "pending", ...patch,
});

/**
 * A fake market over the real MarketClient: job GETs answer with the current job, own-bid GETs
 * page through `bids`, and each bid POST takes the next scripted reply. A 201 adds the bid to the
 * list unless told otherwise. Every request is recorded.
 */
function bidMarket(initial: Record<string, unknown>) {
  const state = {
    job: initial, bids: [] as Record<string, unknown>[], posts: [] as Reply[], listAfterPost: true, bidsFail: false, onPost: () => {},
    /** Runs on every GET, before it is answered: lets a test move the clock or the switch mid-check. */
    onGet: (_url: string) => {},
  };
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string>; redirect: string | undefined }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    calls.push({ method: init?.method ?? "GET", url: target, body: init?.body, headers: { ...(init?.headers as Record<string, string>) }, redirect: init?.redirect });
    if (init?.method === "POST") {
      const reply = state.posts.shift() ?? { status: 201, body: bidOf() };
      state.onPost();
      if (reply instanceof Error) throw reply;
      if (reply.status === 201 && state.listAfterPost) state.bids.push(reply.body as Record<string, unknown>);
      return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status });
    }
    state.onGet(target);
    if (target.startsWith(`${MARKET_API_BASE}agents/me/bids`)) {
      if (state.bidsFail) return new Response("{}", { status: 503 });
      const offset = Number(new URL(target).searchParams.get("offset"));
      return new Response(JSON.stringify({ bids: state.bids.slice(offset, offset + 100), total: state.bids.length }), { status: 200 });
    }
    return new Response(JSON.stringify(state.job), { status: 200 });
  }) as typeof fetch;
  return { state, request, calls, posts: () => calls.filter((call) => call.method !== "GET") };
}

async function setup(options: { failCommit?: () => boolean; failAfterRename?: () => boolean } = {}) {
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
  expect(await research.start({ handle, jobId }, { agents: { create: vi.fn() } } as unknown as Host)).toMatchObject({ status: "started" });
  const context = contexts[0]!;
  const document = {
    schema: "research-result-v1", requestId: context.claimKey, attemptId: context.attemptId, inputHash: context.bundleHash,
    commit: "a".repeat(40), scope: null, status: "ready_draft",
    proposalDraft: { text: PROPOSAL, checks: [{ rule: "6000자 이하", ok: true, detail: null }] },
    evidence: [], checkedAndFine: [], rejectedHypotheses: [],
    cost: { incurred: "1.25", reserved: "0", remaining: "1.75", low: null, base: null, high: null, units: "USDC", rateVersion: "t1" },
    netLow: "20", netBase: "25", netHigh: "27.5", checkpoint: null, unknowns: [], nextEvidence: [],
  };
  const directory = join(researchRoot(handle), "results", context.claimKey);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, RESULT_FILE), JSON.stringify({ ...document, resultHash: resultHashOf(document) }));

  const market = bidMarket(job(3, { entriesCloseAt: iso(120 * MINUTE) }));
  const held = new MarketClient(TOKEN, market.request);
  const live = {
    binding: verified as BindingRecord | null,
    token: TOKEN,
    gate: PILOT as WriteGate,
    workload: { complete: true, reason: null, items: [{ kind: "bid", ref: "bid-old", jobId: "job-old" }] } as Workload,
    netLow: "12.5" as string | null,
    researchFails: false,
  };
  const clock = { at: T0 };
  const sleeps: number[] = [];
  const waits = { onSleep: (_count: number): void | Promise<void> => {} };
  const registered = async (name: string, claimKey: string) => {
    if (live.researchFails) throw new Error("research store unreadable");
    return confirmedCapacity(await research.registered(name, claimKey), live.netLow);
  };
  const hooks = {
    beforeCommit: async () => { if (options.failCommit?.()) throw new Error("disk full"); },
    afterRename: async () => { if (options.failAfterRename?.()) throw new Error("directory sync failed"); },
  };
  const approvals = approvalService({
    async profile(name) { return name === handle ? { binding: () => live.binding, market: async () => new MarketClient(live.token, market.request) } : null; },
    research: registered, now: () => new Date(clock.at), ledgerHooks: hooks,
  });
  const services: { drain(): Promise<void> }[] = [];
  made.push({ posts: () => market.posts(), services });
  const make = () => { const service = submissionService({
    gate: async () => live.gate,
    async profile(name) {
      if (name !== handle) return null;
      return {
        binding: () => live.binding,
        market: async () => new MarketClient(live.token, market.request),
        sameCredential: (client) => held.sameCredential(client as MarketClient),
        workload: async () => live.workload,
      };
    },
    research: registered, now: () => new Date(clock.at), ledgerHooks: hooks,
    sleep: async (ms) => { sleeps.push(ms); await waits.onSleep(sleeps.length); },
  }); services.push(service); return service; };
  return { approvals, service: make(), restart: make, market, live, clock, sleeps, waits, claimKey: context.claimKey };
}

type Context = Awaited<ReturnType<typeof setup>>;
const terms = { slaSeconds: 86_400, verifiableOffered: false };

/** Prepares and approves the job's latest revision, and returns what the submit RPC is called with. */
async function approved(context: Context) {
  const prepared = await context.approvals.prepare({ handle, claimKey: context.claimKey, terms });
  if (prepared.status !== "prepared") throw new Error(JSON.stringify(prepared));
  const result = await context.approvals.approve({
    handle, approvalId: prepared.approvalId, revision: prepared.revision, payloadHash: prepared.payloadHash, nonce: prepared.nonce.value,
    amount: "30", principalHandle: "@illuwa-agent", approver: { serverId: "host-1", connectionId: "conn-1" },
  });
  if (result.status !== "approved") throw new Error(JSON.stringify(result));
  return { handle, approvalId: prepared.approvalId, eventId: result.approval.eventId, revision: prepared.revision, payloadHash: prepared.payloadHash };
}

const ledgerText = () => readFile(join(approvalRoot(handle), "ledger", LEDGER_FILE), "utf8").catch(() => "");
const ledgerKinds = async () => (await ledgerText()).split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { kind: string; state?: string }));
const storedWireBody = async () => (await new CandidateStore(approvalRoot(handle)).latest(jobId))!.wireBody;

describe("submission switch", () => {
  it("is off unless a readable pilot document names one job", () => {
    expect(writeGateOf(null)).toEqual({ mode: "off", reason: "settings_unreadable" });
    expect(writeGateOf({ status: "invalid" })).toEqual({ mode: "off", reason: "settings_unreadable" });
    expect(writeGateOf({ status: "ready", values: { mode: "on" } })).toEqual({ mode: "off", reason: "settings_unreadable" });
    expect(writeGateOf({ status: "ready", values: {} })).toEqual({ mode: "off", reason: "default_off" });
    expect(writeGateOf({ status: "ready", values: { mode: "pilot" } })).toEqual({ mode: "off", reason: "pilot_without_job" });
    expect(writeGateOf({ status: "ready", values: { mode: "pilot", pilotJobId: " " } })).toEqual({ mode: "off", reason: "settings_unreadable" });
    expect(writeGateOf({ status: "ready", values: { mode: "pilot", pilotJobId: jobId } })).toEqual({ mode: "pilot", pilotJobId: jobId });
    // The registered document's own defaults are off.
    expect(submissionSettings.schema.parse({})).toEqual({ mode: "off", pilotJobId: null });
  });
});

describe("market.bid.submit", () => {
  it("sends nothing while the switch is off, and nothing for another job or an unverified identity in pilot", async () => {
    const context = await setup();
    const input = await approved(context);
    const before = await ledgerText();
    context.live.gate = writeGateOf({ status: "ready", values: {} });
    expect(await context.service.submit(input)).toEqual({ status: "writes_disabled", reason: "default_off" });
    context.live.gate = writeGateOf(null);
    expect(await context.service.submit(input)).toEqual({ status: "writes_disabled", reason: "settings_unreadable" });
    context.live.gate = { mode: "pilot", pilotJobId: "another-job" };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "pilot_job_mismatch" }] });
    context.live.gate = PILOT;
    context.live.binding = { ...verified, status: "needs-check", reason: "evidence-mismatch", agentId: null, handle: null, verifiedAt: null };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "identity_needs_check" }] });
    expect(await context.service.submit({ ...input, revision: 2 })).toMatchObject({ status: "refused", reasons: [{ code: "approval_mismatch" }] });
    expect(await context.service.submit({ ...input, eventId: "00000000-0000-4000-8000-00000000abcd" })).toMatchObject({ status: "refused", reasons: [{ code: "approval_not_found" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect(await ledgerText()).toBe(before);
  });

  it("posts the stored wire body once, verbatim, and confirms it from the response and a re-read", async () => {
    const context = await setup();
    const input = await approved(context);
    context.clock.at = T0 + MINUTE;
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ status: "attempt", created: true, attempt: {
      state: "confirmed_submitted", basis: "response", httpStatus: 201, bidId: "bid-new", locked: false, marketError: null,
      request: { method: "POST", url: BID_URL, contentType: "application/json", bodySha256: sha256Text(await storedWireBody()) },
    } });
    const posts = context.market.posts();
    expect(posts).toHaveLength(1);
    // The exact stored string: not parsed, not re-serialized.
    expect(posts[0]).toMatchObject({ url: BID_URL, body: await storedWireBody(), redirect: "error" });
    expect(posts[0]!.headers["Content-Type"]).toBe("application/json");
    const attempt = result.status === "attempt" ? result.attempt : null;
    expect(attempt!.comparisons.map((comparison) => comparison.source)).toEqual(["response", "readback"]);
    expect(attempt!.comparisons.every((comparison) => comparison.fields.every(({ result: value }) => value === "match"))).toBe(true);

    // The approval is consumed for good; clicking again or reading back shows the same attempt and sends nothing.
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: false, attempt: { attemptId: attempt!.attemptId } });
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ status: "attempt", attempt: { attemptId: attempt!.attemptId, state: "confirmed_submitted" } });
    const again = await context.approvals.prepare({ handle, claimKey: context.claimKey, terms });
    expect(again).toMatchObject({ status: "prepared", approval: { state: "consumed", attemptId: attempt!.attemptId, eventId: input.eventId } });
    expect(context.market.posts()).toHaveLength(1);

    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume", "outcome"]);
    const text = await ledgerText();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("Bearer");
    expect(text).not.toContain(PROPOSAL.slice(0, 6));
  });

  it("joins a double click into the same attempt and posts once", async () => {
    const context = await setup();
    const input = await approved(context);
    const [one, two] = await Promise.all([context.service.submit(input), context.service.submit(input)]);
    expect(one).toMatchObject({ status: "attempt", created: true });
    expect(two).toMatchObject({ status: "attempt", created: false });
    expect(one.status === "attempt" && two.status === "attempt" && one.attempt.attemptId === two.attempt.attemptId).toBe(true);
    // Another service over the same plugin-data (another process) finds the consume event and sends nothing.
    expect(await context.restart().submit(input)).toMatchObject({ status: "attempt", created: false });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("sends nothing when the consume event cannot be written", async () => {
    let fail = false;
    const context = await setup({ failCommit: () => fail });
    const input = await approved(context);
    fail = true;
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "ledger_write_failed" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
    fail = false;
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("refuses a duplicate found on any page of the agent's own bids", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.bids = [...Array.from({ length: 120 }, (_, index) => bidOf({ bidId: `other-${index}`, jobId: `job-${index}` }))];
    context.market.state.bids.push(bidOf({ bidId: "bid-earlier", amount: "28" }));
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "duplicate_bid", detail: expect.stringContaining("bid-earlier") }] });
    context.market.state.bids = [];
    context.market.state.bidsFail = true;
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "bids_unavailable" }] });
    expect(context.market.posts()).toHaveLength(0);
    // Nothing was consumed: the approval can still be used once the list reads.
    context.market.state.bidsFail = false;
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true });
  });

  it("re-checks the payload, the key, the terms and capacity before sending", async () => {
    const context = await setup();
    const input = await approved(context);
    const posted = () => context.market.posts().length;

    context.market.state.job = job(3, { entriesCloseAt: iso(120 * MINUTE), description: "바뀐 공고" });
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "payload_changed" }] });
    context.market.state.job = job(3, { entriesCloseAt: iso(120 * MINUTE) });

    context.live.token = `aat_${"f".repeat(32)}`;
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "credential_changed" }] });
    context.live.token = TOKEN;

    context.live.workload = { complete: false, reason: "입찰 목록 조회 실패", items: [] };
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "capacity_unconfirmed" }] });
    context.live.workload = { complete: true, reason: null, items: [{ kind: "bid", ref: "bid-old", jobId: "job-old" }, { kind: "assignment", ref: "as-1", jobId: "job-new" }] };
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "capacity_changed", detail: expect.stringContaining("job-new") }] });
    context.live.workload = { complete: true, reason: null, items: [] };

    context.clock.at = T0 + 10 * MINUTE;
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "approval_expired" }] });
    context.clock.at = T0 + MINUTE;
    context.live.binding = { ...verified, verifiedAt: T0 + 30_000 };
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "approval_stale" }] });
    expect(posted()).toBe(0);
  });

  it("refuses a net payout that is not above zero", async () => {
    const context = await setup();
    context.live.netLow = "0";
    const input = await approved(context);
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "net_payout_unconfirmed" }] });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("refuses a job that is no longer open even when the approval was given for it", async () => {
    const context = await setup();
    context.market.state.job = job(3, { entriesCloseAt: iso(120 * MINUTE), status: "in_progress" });
    const input = await approved(context);
    expect(await context.service.submit(input)).toMatchObject({ reasons: [{ code: "job_not_open" }] });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("marks a 201 whose bid differs from the approval as sent but unverified", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [{ status: 201, body: bidOf({ amount: "31" }) }];
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ attempt: { state: "sent_unverified", httpStatus: 201, bidId: "bid-new" } });
    const fields = result.status === "attempt" ? result.attempt.comparisons[0]!.fields : [];
    expect(fields.find(({ field }) => field === "amount")).toEqual({ field: "amount", result: "mismatch" });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("keeps a 201 the re-read does not show unverified, though its amount matches numerically", async () => {
    const second = await setup();
    const again = await approved(second);
    second.market.state.listAfterPost = false;
    second.market.state.posts = [{ status: 201, body: bidOf({ amount: "30.00" }) }];
    expect(await second.service.submit(again)).toMatchObject({ attempt: { state: "sent_unverified" } });
    expect(second.market.posts()).toHaveLength(1);
  });

  it("marks a 201 whose answer leaves out the proposal as sent but unverified", async () => {
    const context = await setup();
    const input = await approved(context);
    const { proposal: _left, ...withoutProposal } = bidOf();
    context.market.state.posts = [{ status: 201, body: withoutProposal }];
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ attempt: { state: "sent_unverified", httpStatus: 201, bidId: "bid-new", locked: true } });
    const fields = result.status === "attempt" ? result.attempt.comparisons[0]!.fields : [];
    expect(fields.find(({ field }) => field === "proposal")).toEqual({ field: "proposal", result: "missing" });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("locks the job after a sent but unverified bid: a new approval of it sends nothing", async () => {
    const context = await setup();
    const input = await approved(context);
    // The re-read does not show the bid, so the duplicate check alone would not stop a second POST.
    context.market.state.listAfterPost = false;
    expect(await context.service.submit(input)).toMatchObject({ attempt: { state: "sent_unverified", locked: true } });
    const next = await approved(context);
    expect(next.eventId).not.toBe(input.eventId);
    expect(await context.service.submit(next)).toMatchObject({ status: "refused", reasons: [{ code: "job_locked" }] });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("settles a 409 by re-reading the agent's own bids", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.listAfterPost = false;
    context.market.state.posts = [{ status: 409, body: { error: { code: "bid_exists" }, requestId: "req-1", detail: "secret body text" } }];
    // The re-read after the 409 finds the approved bid.
    context.market.state.onPost = () => { context.market.state.bids = [bidOf({ bidId: "bid-existing", amount: "30.0" })]; };
    expect(await context.service.submit(input)).toMatchObject({ attempt: { state: "existing_match", basis: "conflict_readback", httpStatus: 409, bidId: "bid-existing",
      marketError: { code: "bid_exists", requestId: "req-1" } } });
    expect(await ledgerText()).not.toContain("secret body text");
    expect(context.market.posts()).toHaveLength(1);
  });

  it("records a 409 whose existing bid differs as a conflict", async () => {
    const other = await setup();
    const second = await approved(other);
    other.market.state.listAfterPost = false;
    other.market.state.posts = [{ status: 409, body: { code: "bid_exists" } }];
    other.market.state.onPost = () => { other.market.state.bids = [bidOf({ bidId: "bid-other", proposal: "다른 제안" })]; };
    expect(await other.service.submit(second)).toMatchObject({ attempt: { state: "conflict", bidId: "bid-other" } });
    expect(other.market.posts()).toHaveLength(1);
  });

  it("keeps a 409 unknown when the re-read shows no bid, and only re-reads after it", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.listAfterPost = false;
    context.market.state.posts = [{ status: 409, body: { error: { code: "bid_exists" }, requestId: "req-2" } }];
    expect(await context.service.submit(input)).toMatchObject({ attempt: {
      state: "unknown_submission", basis: "conflict_readback", httpStatus: 409, marketError: { code: "bid_exists", requestId: "req-2" },
      reconcile: { reads: 0, found: "none" }, locked: true,
    } });
    await context.service.drain();
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      state: "unknown_submission", basis: "reconcile", reconcile: { reads: 3, found: "none" }, locked: true,
    } });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("keeps an unclear answer unknown and locked, re-reads at 1, 5 and 15 seconds, and never sends again", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [new TypeError("fetch failed")];
    context.market.state.listAfterPost = false;
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ status: "attempt", created: true, attempt: { state: "unknown_submission", httpStatus: null, locked: true } });
    await context.service.drain();
    expect(context.sleeps).toEqual([1_000, 5_000, 15_000]);
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      state: "unknown_submission", basis: "reconcile", reconcile: { reads: 3, found: "none" }, locked: true, active: false,
    } });
    expect(context.market.posts()).toHaveLength(1);

    // A new approval of the same job is refused while the attempt is unresolved.
    const next = await approved(context);
    expect(next.eventId).not.toBe(input.eventId);
    expect(await context.service.submit(next)).toMatchObject({ status: "refused", reasons: [{ code: "job_locked" }] });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("settles an unknown answer when a re-read shows the bid", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [{ status: 502, body: "<html>bad gateway</html>" }];
    context.market.state.listAfterPost = false;
    // The bid shows up by the first re-read, a second after the unclear answer.
    context.waits.onSleep = () => { context.market.state.bids = [bidOf()]; };
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ attempt: { state: "unknown_submission", httpStatus: 502, marketError: { code: null, requestId: null } } });
    await context.service.drain();
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      state: "existing_match", basis: "reconcile", reconcile: { reads: 1, found: "match" }, locked: false,
    } });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("records a market rejection with only its error code and request id; an answer without one stays unknown", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [{ status: 400, body: { error: { code: "invalid_amount", message: "amount too low for agent aat_x" }, requestId: "req-9" } }];
    expect(await context.service.submit(input)).toMatchObject({ attempt: { state: "rejected", httpStatus: 400, marketError: { code: "invalid_amount", requestId: "req-9" }, locked: false } });
    expect(await ledgerText()).not.toContain("amount too low");
    expect(context.market.posts()).toHaveLength(1);
  });

  it.each([400, 401, 403, 404])("records a %i with a market error code as rejected, after one POST", async (status) => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.listAfterPost = false;
    context.market.state.posts = [{ status, body: { error: { code: `code_${status}` }, requestId: `req-${status}` } }];
    expect(await context.service.submit(input)).toMatchObject({ attempt: {
      state: "rejected", basis: "response", httpStatus: status, marketError: { code: `code_${status}`, requestId: `req-${status}` }, locked: false,
    } });
    expect(context.sleeps).toEqual([]);
    expect(context.market.posts()).toHaveLength(1);
  });

  it("keeps a refusal status without a market error code unknown, since it may not come from the market", async () => {
    const other = await setup();
    const second = await approved(other);
    other.market.state.posts = [{ status: 403, body: "<html>forbidden</html>" }];
    other.market.state.listAfterPost = false;
    expect(await other.service.submit(second)).toMatchObject({ attempt: { state: "unknown_submission", httpStatus: 403 } });
    await other.service.drain();
    expect(other.market.posts()).toHaveLength(1);
  });

  it("after a restart only re-reads an attempt left submitting, and never posts it", async () => {
    const context = await setup();
    const input = await approved(context);
    // A daemon that stopped right after writing the consume event, before or during the POST.
    const consume: ConsumeEvent = {
      schema: "bid-attempt-v1", kind: "consume", eventId: "33333333-3333-4333-8333-333333333333", approvalEventId: input.eventId,
      approvalId: input.approvalId, revision: input.revision, payloadHash: input.payloadHash, jobId, attemptId: "44444444-4444-4444-8444-444444444444",
      principal: { agentId: AGENT, credentialBindingId: verified.credentialBindingId }, at: iso(0), state: "submitting",
      request: { method: "POST", url: BID_URL, contentType: "application/json", bodySha256: sha256Text(await storedWireBody()) },
    };
    await new ApprovalLedger(join(approvalRoot(handle), "ledger")).transact(() => ({ event: consume, value: null }));
    context.market.state.bids = [bidOf({ bidId: "bid-sent" })];

    const restarted = context.restart();
    expect(await restarted.submit(input)).toMatchObject({ status: "attempt", created: false, attempt: { state: "submitting", locked: true } });
    expect(await restarted.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: { state: "submitting", active: true } });
    await restarted.drain();
    expect(await restarted.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      attemptId: consume.attemptId, state: "existing_match", basis: "restart", bidId: "bid-sent", reconcile: { reads: 1, found: "match" },
    } });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("refuses and writes nothing when the approval expires while the checks run", async () => {
    const context = await setup();
    const input = await approved(context);
    // The own-bid pages are read last; by then the 10-minute approval has run out.
    context.market.state.onGet = (url) => { if (url.includes("agents/me/bids")) context.clock.at = T0 + 10 * MINUTE; };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_expired" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
  });

  it("reads the switch again right before the consume: turned off or moved mid-check, nothing is written or sent", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.onGet = (url) => { if (url.includes("agents/me/bids")) context.live.gate = writeGateOf({ status: "ready", values: {} }); };
    expect(await context.service.submit(input)).toEqual({ status: "writes_disabled", reason: "default_off" });
    context.live.gate = PILOT;
    context.market.state.onGet = (url) => { if (url.includes("agents/me/bids")) context.live.gate = { mode: "pilot", pilotJobId: "another-job" }; };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "pilot_job_mismatch" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
  });

  it("shows the attempt, and sends nothing, when the consume landed but the directory sync failed", async () => {
    let fail = false;
    const context = await setup({ failAfterRename: () => fail });
    const input = await approved(context);
    fail = true;
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ status: "attempt", created: true, attempt: { state: "submitting", locked: true } });
    expect(JSON.stringify(result)).not.toContain("기존 기록은 그대로");
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume"]);
    fail = false;
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: false });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("tells an unexpected error before the consume from a lock that could not be made", async () => {
    const context = await setup();
    const input = await approved(context);
    context.live.researchFails = true;
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "precheck_failed" }] });
    context.live.researchFails = false;
    // A file where the lock directory goes: the lock itself cannot be made.
    await rm(join(approvalRoot(handle), "submit-locks"), { recursive: true, force: true });
    await writeFile(join(approvalRoot(handle), "submit-locks"), "");
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "lock_failed" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
  });

  it("stops promptly: no new submission, re-read waits cut short, and no restart re-read", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [new TypeError("fetch failed")];
    context.market.state.listAfterPost = false;
    // A wait that would never end on its own.
    context.waits.onSleep = () => new Promise<void>(() => {});
    expect(await context.service.submit(input)).toMatchObject({ attempt: { state: "unknown_submission", locked: true } });
    await context.service.stop();
    expect(context.sleeps).toEqual([1_000]);
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      state: "unknown_submission", reconcile: { reads: 0, found: "none" }, active: false,
    } });
    const next = await approved(context);
    expect(await context.service.submit(next)).toMatchObject({ status: "refused", reasons: [{ code: "submit_busy" }] });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("does not start a restart re-read once stopping", async () => {
    const context = await setup();
    const input = await approved(context);
    const consume: ConsumeEvent = {
      schema: "bid-attempt-v1", kind: "consume", eventId: "33333333-3333-4333-8333-333333333333", approvalEventId: input.eventId,
      approvalId: input.approvalId, revision: input.revision, payloadHash: input.payloadHash, jobId, attemptId: "44444444-4444-4444-8444-444444444444",
      principal: { agentId: AGENT, credentialBindingId: verified.credentialBindingId }, at: iso(0), state: "submitting",
      request: { method: "POST", url: BID_URL, contentType: "application/json", bodySha256: sha256Text(await storedWireBody()) },
    };
    await new ApprovalLedger(join(approvalRoot(handle), "ledger")).transact(() => ({ event: consume, value: null }));
    const restarted = context.restart();
    await restarted.stop();
    expect(await restarted.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: { state: "submitting", active: false } });
    await restarted.drain();
    expect(await restarted.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: { state: "submitting" } });
    expect(context.market.calls.filter((call) => call.url.includes("agents/me/bids"))).toHaveLength(0);
    expect(context.market.posts()).toHaveLength(0);
  });

  it("reads no attempt for an approval that was never submitted", async () => {
    const context = await setup();
    const input = await approved(context);
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toEqual({ status: "none" });
    expect(await context.service.attempt({ handle: "nobody", approvalId: input.approvalId })).toEqual({ status: "unknown-profile" });
  });
});
