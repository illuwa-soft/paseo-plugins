import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
import { currentInputsOf } from "../approval/current";
import { submissionService } from "./service";
import { RETENTION_POLICY } from "../../shared/audit";
import { observedKinds } from "../audit/observations";
import { retainProfile } from "../audit/retention";
import { auditService } from "../audit/service";
import { TombstoneStore } from "../approval/tombstone";
import { StateStore } from "../state";
import { SUBMISSION_POLICY } from "../../shared/submission";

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
    job: initial, bids: [] as Record<string, unknown>[], posts: [] as Reply[], listAfterPost: true, bidsFail: false,
    /** Runs on every POST, before it is answered; awaited, so a test can take a lock first. */
    onPost: (): void | Promise<void> => {},
    /** Runs on every GET, before it is answered: lets a test move the clock or the switch mid-check. */
    onGet: (_url: string) => {},
  };
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string>; redirect: string | undefined }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    calls.push({ method: init?.method ?? "GET", url: target, body: init?.body, headers: { ...(init?.headers as Record<string, string>) }, redirect: init?.redirect });
    if (init?.method === "POST") {
      const reply = state.posts.shift() ?? { status: 201, body: bidOf() };
      await state.onPost();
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

/** This job's post-award estimate: `hours` of work at the hourly rate and up to 2 container units. */
const costsOf = (hours: string) => [
  { id: "work", kind: "time", phase: "post_award", low: "0.25", base: "0.5", high: hours },
  { id: "box", kind: "container", phase: "post_award", rateId: "box", low: "1", base: "1", high: "2" },
];
const schedulePass = { gateId: "schedule", choice: "pass", source: "manual", confidence: null, reason: "납품 SLA 확인", evidenceHash: "", at: "2026-12-07T00:00:00Z" };
const myselfOf = (hours: string[]) => ({ commitments: hours.map((value, index) => ({ id: `m${index + 1}`, label: "", hours: value, containerUnits: "0" })), complete: true });

/**
 * By default the current inputs pass on their own: A 30, cost high 1h × 20 + 2 × 0.5 = 21, so the net
 * low is 30 × 0.95 − 21 = 7.5; hours 2 (Myself) + 1 (job-old) + 1 (this job) of 40, containers 2 of 4.
 * `hourHigh` and `availableHours` set them to fail from the start while the bundle copy still says pass.
 */
async function setup(options: { failCommit?: () => boolean; failAfterRename?: () => boolean; hourHigh?: string; availableHours?: string } = {}) {
  const board = fakeMarket([{ body: { jobs: [job(1), job(2), job(3)] } }, { body: { jobs: [] } }]);
  const values: Settings = configSchema.parse({ enabled: false, handle });
  const rates = { values: economicsSchema.parse({ hourlyRate: "20", costTableVersion: "t1", availableHours: options.availableHours ?? "40", containerLimit: "4",
    rates: [{ id: "box", kind: "container", unit: "container", price: "0.5" }] }) };
  const economics = { read: async () => ({ status: "ready", values: rates.values }) };
  const recommendations = startRecommendations({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} },
    { board: async () => new MarketClient(TOKEN, board.request), root: recommendationRoot, now: () => new Date(), economics, workload: async () => null });
  await recommendations.refresh(handle);
  await recommendations.saveInputs({ handle, baseRevision: 0, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed",
    costs: costsOf(options.hourHigh ?? "1"), judgments: [schedulePass] }) } });
  await recommendations.saveInputs({ handle, baseRevision: 1, job: { jobId: "job-old", inputs: jobInputsEdit.parse({ amount: "10", amountSource: "existing_bid",
    costs: [{ id: "work", kind: "time", phase: "post_award", low: "1", base: "1", high: "1" }], judgments: [schedulePass] }) } });
  await recommendations.saveInputs({ handle, baseRevision: 2, myself: myselfOf(["2"]) });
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
  const live = {
    binding: verified as BindingRecord | null,
    token: TOKEN,
    gate: PILOT as WriteGate,
    workload: { complete: true, reason: null, items: [{ kind: "bid", ref: "bid-old", jobId: "job-old" }] } as Workload,
    netLow: "12.5" as string | null,
    researchFails: false,
    /** The client the identity binding was checked with; replaced to model a key rotation mid-check. */
    held: new MarketClient(TOKEN, market.request),
    /** Runs on every switch read with its count, before it is answered: lets a test move the clock mid-check. */
    onGate: (_count: number): void | Promise<void> => {},
    /** Runs on every workload read with its count, before it is answered; awaited, so a test can save inputs first. */
    onWorkload: (_count: number): void | Promise<void> => {},
  };
  let workloadReads = 0;
  let gateReads = 0;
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
    gate: async () => { gateReads += 1; await live.onGate(gateReads); return live.gate; },
    async profile(name) {
      if (name !== handle) return null;
      return {
        binding: () => live.binding,
        market: async () => new MarketClient(live.token, market.request),
        sameCredential: (client) => live.held.sameCredential(client as MarketClient),
        workload: async () => { workloadReads += 1; await live.onWorkload(workloadReads); return live.workload; },
      };
    },
    research: registered, now: () => new Date(clock.at), ledgerHooks: hooks,
    inputs: (name) => currentInputsOf(recommendationRoot(name), economics),
    sleep: async (ms) => { sleeps.push(ms); await waits.onSleep(sleeps.length); },
  }); services.push(service); return service; };
  return { approvals, service: make(), restart: make, market, live, clock, sleeps, waits, claimKey: context.claimKey, rates, recommendations };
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

  describe("current operator inputs, rate settings and workload (PR #80, S1)", () => {
    it("refuses a raised hourly rate or reduced available hours as a settings change, and sends once when they are back", async () => {
      const context = await setup();
      const input = await approved(context);
      const before = context.rates.values;
      context.rates.values = { ...before, hourlyRate: "40" };
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "settings_changed" }] });
      context.rates.values = { ...before, availableHours: "3" };
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "settings_changed" }] });
      expect(context.market.posts()).toHaveLength(0);
      expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      // Unchanged inputs: the same approval still submits, once.
      context.rates.values = before;
      expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true });
      expect(context.market.posts()).toHaveLength(1);
    });

    it("refuses a raised cost estimate as an inputs change: no consume, no POST", async () => {
      const context = await setup();
      const input = await approved(context);
      await context.recommendations.saveInputs({ handle, baseRevision: 3, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed",
        costs: costsOf("1.5"), judgments: [schedulePass] }) } });
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "inputs_changed", detail: expect.stringContaining("r3") }] });
      expect(context.market.posts()).toHaveLength(0);
      expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
    });

    it("refuses an added Myself commitment as a Myself change", async () => {
      const context = await setup();
      const input = await approved(context);
      await context.recommendations.saveInputs({ handle, baseRevision: 3, myself: myselfOf(["2", "30"]) });
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "myself_changed" }] });
      expect(context.market.posts()).toHaveLength(0);
      expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
    });

    it("computes the net low from the current inputs, not from the research bundle", async () => {
      // Cost high 1.5h × 20 + 1 = 31 > 28.5: the bundle copy still says a net low of 12.5.
      const context = await setup({ hourHigh: "1.5" });
      const input = await approved(context);
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "net_payout_unconfirmed", detail: expect.stringContaining("-2.5") }] });
      expect(context.market.posts()).toHaveLength(0);
    });

    it("computes capacity from the current hours, containers and workload, not from the bundle's gate", async () => {
      // 2 (Myself) + 1 (job-old) + 1 (this job) = 4 hours of 3: the bundle copy still says the gate passed.
      const context = await setup({ availableHours: "3" });
      const input = await approved(context);
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "capacity_exceeded", detail: expect.stringContaining("capacity_hold") }] });
      expect(context.market.posts()).toHaveLength(0);
    });

    it("reads the inputs again right before the consume: a change during the own-bid read sends nothing", async () => {
      const context = await setup();
      const input = await approved(context);
      const before = context.rates.values;
      context.market.state.onGet = (url) => {
        if (url.startsWith(`${MARKET_API_BASE}agents/me/bids`)) context.rates.values = { ...before, hourlyRate: "40" };
      };
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "settings_changed" }] });
      expect(context.market.posts()).toHaveLength(0);
      expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
    });

    describe("a change after the last read before the locks is seen by the consume decision (PR #80, S1-race)", () => {
      it("refuses a Myself commitment saved during the switch read under the locks", async () => {
        const context = await setup();
        const input = await approved(context);
        let saved = false;
        // The second switch read is the one under the locks, after step 5b's inputs read.
        context.live.onGate = async (count) => {
          if (count !== 2) return;
          expect(await context.recommendations.saveInputs({ handle, baseRevision: 3, myself: myselfOf(["2", "30"]) })).toMatchObject({ status: "saved" });
          saved = true;
        };
        expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "myself_changed" }] });
        expect(saved).toBe(true);
        expect(context.market.posts()).toHaveLength(0);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      });

      it("refuses inputs that break the capacity, saved during the latest-revision read under the locks", async () => {
        const context = await setup();
        const input = await approved(context);
        let armed = false;
        let saved = false;
        context.live.onGate = (count) => { if (count === 2) armed = true; };
        const latest = CandidateStore.prototype.latest;
        const spy = vi.spyOn(CandidateStore.prototype, "latest").mockImplementation(async function (this: CandidateStore, id: string) {
          const record = await latest.call(this, id);
          if (armed && !saved) {
            // 2 (Myself) + 1 (job-old) + 39 (this job) hours of 40.
            await context.recommendations.saveInputs({ handle, baseRevision: 3, job: { jobId, inputs: jobInputsEdit.parse({ amount: "30", amountSource: "proposed",
              costs: costsOf("39"), judgments: [schedulePass] }) } });
            saved = true;
          }
          return record;
        });
        try {
          expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "inputs_changed", detail: expect.stringContaining("r4") }] });
        } finally { spy.mockRestore(); }
        expect(saved).toBe(true);
        expect(context.market.posts()).toHaveLength(0);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      });

      it("refuses rate settings changed after step 5b's read, before the locks are taken", async () => {
        const context = await setup();
        const input = await approved(context);
        const before = context.rates.values;
        // The second workload read is step 5b's, right after its inputs read and before the locks.
        context.live.onWorkload = (count) => { if (count === 2) context.rates.values = { ...before, availableHours: "0" }; };
        expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "settings_changed" }] });
        expect(context.rates.values.availableHours).toBe("0");
        expect(context.market.posts()).toHaveLength(0);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      });

      it("refuses rate settings changed during the switch read under the locks", async () => {
        const context = await setup();
        const input = await approved(context);
        const before = context.rates.values;
        context.live.onGate = (count) => { if (count === 2) context.rates.values = { ...before, hourlyRate: "40" }; };
        expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "settings_changed" }] });
        expect(context.market.posts()).toHaveLength(0);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      });

      it("refuses a new bid or an incomplete workload read during the switch read under the locks", async () => {
        const context = await setup();
        const input = await approved(context);
        const before = context.live.workload;
        context.live.onGate = (count) => { if (count === 2) context.live.workload = { ...before, items: [...before.items, { kind: "bid", ref: "bid-x", jobId: "job-x" }] }; };
        expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "capacity_changed" }] });
        context.live.workload = before;
        context.live.onGate = (count) => { if (count === 4) context.live.workload = { complete: false, reason: "bids_partial", items: before.items }; };
        expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "capacity_unconfirmed" }] });
        expect(context.market.posts()).toHaveLength(0);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
      });

      it("still submits once when the reads under the locks leave the inputs and settings as they were", async () => {
        const context = await setup();
        const input = await approved(context);
        let reads = 0;
        context.live.onGate = (count) => { if (count === 2) reads += 1; };
        context.live.onWorkload = (count) => { if (count === 2) reads += 1; };
        expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true });
        expect(reads).toBe(2);
        expect(context.market.posts()).toHaveLength(1);
        expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume", "outcome"]);
      });
    });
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

  /**
   * Another holder of the ledger lock (the retention cleanup, #79) takes it right before the POST is
   * answered, so the outcome has to wait for it. `release` ends the hold.
   */
  function holdLedgerAtPost(context: Context) {
    let release!: () => void;
    const released = new Promise<void>((done) => { release = done; });
    let held: Promise<unknown> = Promise.resolve();
    context.market.state.onPost = () => new Promise<void>((taken) => {
      held = new StateStore(join(approvalRoot(handle), "ledger")).locked(async () => { taken(); await released; });
    });
    return { release: async () => { release(); await held; } };
  }

  it("records a 201 outcome although a cleanup holds the ledger lock when the answer comes back (#87)", async () => {
    const context = await setup();
    const input = await approved(context);
    const hold = holdLedgerAtPost(context);
    // The hold ends only once the outcome write has started waiting.
    context.waits.onSleep = () => hold.release();
    try {
      expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true, attempt: {
        state: "confirmed_submitted", basis: "response", httpStatus: 201, bidId: "bid-new", locked: false,
      } });
    } finally { await hold.release(); }
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume", "outcome"]);
    expect(context.market.posts()).toHaveLength(1);
  });

  it("keeps the attempt consumed and locked when its outcome cannot be written in time, and settles it only by re-reading (#87)", async () => {
    const context = await setup();
    const input = await approved(context);
    const hold = holdLedgerAtPost(context);
    let result: Awaited<ReturnType<typeof context.service.submit>>;
    try { result = await context.service.submit(input); }
    finally { await hold.release(); }
    // Never shown as unsent: the consume event stands and the job stays locked.
    expect(result).toMatchObject({ status: "attempt", created: true, attempt: { state: "submitting", locked: true, active: false } });
    // The write was retried, with growing waits, for the whole bounded deadline before it gave up.
    const waited = context.sleeps.reduce((sum, ms) => sum + ms, 0);
    expect(waited).toBeGreaterThanOrEqual(SUBMISSION_POLICY.outcomeWrite.deadlineMs);
    expect(Math.max(...context.sleeps)).toBeLessThanOrEqual(SUBMISSION_POLICY.outcomeWrite.maxRetryMs);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume"]);
    // A new approval of the job sends nothing while the attempt is unsettled.
    expect(await context.restart().submit(input)).toMatchObject({ status: "attempt", created: false, attempt: { state: "submitting", locked: true } });

    // Reading the attempt starts the restart re-read: GETs only, and the bid the POST made settles it.
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: { state: "submitting" } });
    await context.service.drain();
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toMatchObject({ attempt: {
      state: "existing_match", basis: "restart", bidId: "bid-new",
    } });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("writes an outcome once although its first write landed before failing (#87)", async () => {
    let failOnce = false;
    const context = await setup({ failAfterRename: () => { const fail = failOnce; failOnce = false; return fail; } });
    const input = await approved(context);
    // The outcome is the next write after the POST: it lands, then the directory sync fails once.
    context.market.state.onPost = async () => { failOnce = true; };
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", attempt: { state: "confirmed_submitted" } });
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval", "consume", "outcome"]);
    expect(context.market.posts()).toHaveLength(1);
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

  it("refuses and writes nothing when the approval expires during the switch read right before the consume", async () => {
    const context = await setup();
    const input = await approved(context);
    // The second switch read is the one under the locks, after the decision's first clock read.
    context.live.onGate = (count) => { if (count === 2) context.clock.at = T0 + 10 * MINUTE; };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_expired" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).map((event) => event.kind)).toEqual(["approval"]);
  });

  it("refuses and writes nothing when the approval expires during the latest-revision read right before the consume", async () => {
    const context = await setup();
    const input = await approved(context);
    // Armed by the switch read under the locks, so only the latest-revision read that follows it moves the clock.
    let armed = false;
    context.live.onGate = (count) => { if (count === 2) armed = true; };
    const latest = CandidateStore.prototype.latest;
    const spy = vi.spyOn(CandidateStore.prototype, "latest").mockImplementation(async function (this: CandidateStore, id: string) {
      const record = await latest.call(this, id);
      if (armed) context.clock.at = T0 + 10 * MINUTE;
      return record;
    });
    try {
      expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_expired" }] });
    } finally { spy.mockRestore(); }
    expect(armed).toBe(true);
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

  // PR #80 review F1: the binding, the held key and the latest revision can change while the own-bid
  // list is read; the final consume checks them again, so a stale approval is never consumed or posted.
  it("sends nothing when the identity binding is re-checked while the own bids are read", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.onGet = (url) => {
      if (url.includes("agents/me/bids")) context.live.binding = { ...verified, status: "needs-check", reason: "key-rotated", agentId: null, handle: null } as BindingRecord;
    };
    const result = await context.service.submit(input);
    expect(result).toMatchObject({ status: "refused", reasons: [{ code: "approval_stale" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).filter((event) => event.kind === "consume")).toHaveLength(0);
  });

  it("sends nothing when the binding is verified again, with a new generation, while the own bids are read", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.onGet = (url) => {
      if (url.includes("agents/me/bids")) context.live.binding = { ...verified, verifiedAt: T0 + 1, checkedAt: T0 + 1 };
    };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_stale" }] });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("sends nothing when the held client's key is no longer the verified one at the consume", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.onGet = (url) => {
      if (url.includes("agents/me/bids")) context.live.held = new MarketClient(`aat_${"f".repeat(32)}`, context.market.request);
    };
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "credential_changed" }] });
    expect(context.market.posts()).toHaveLength(0);
  });

  it("sends nothing when a new revision is prepared while the own bids are read", async () => {
    const context = await setup();
    const input = await approved(context);
    const spy = vi.spyOn(MarketClient.prototype, "bids").mockImplementationOnce(async function () {
      spy.mockRestore();
      const newer = await context.approvals.prepare({ handle, claimKey: context.claimKey, terms: { ...terms, slaSeconds: 172_800 } });
      expect(newer).toMatchObject({ status: "prepared", revision: input.revision + 1 });
      return { bids: [], total: 0 };
    });
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_stale" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect((await ledgerKinds()).filter((event) => event.kind === "consume")).toHaveLength(0);
  });

  it("holds the job's candidate lock from the latest-revision check through the consume write", async () => {
    const lockOwner = join(approvalRoot(handle), "candidate-locks", sha256(jobId), "state.lock", "owner.json");
    // The first ledger commit after the approval is the consume line: the lock must still be held then.
    const watch = { on: false, held: null as boolean | null };
    const context = await setup({ failCommit: () => { if (watch.on && watch.held === null) watch.held = existsSync(lockOwner); return false; } });
    const input = await approved(context);
    watch.on = true;
    expect(await context.service.submit(input)).toMatchObject({ status: "attempt", created: true });
    expect(watch.held).toBe(true);
    expect(context.market.posts()).toHaveLength(1);
    expect(existsSync(lockOwner)).toBe(false);
  });

  it("reads no attempt for an approval that was never submitted", async () => {
    const context = await setup();
    const input = await approved(context);
    expect(await context.service.attempt({ handle, approvalId: input.approvalId })).toEqual({ status: "none" });
    expect(await context.service.attempt({ handle: "nobody", approvalId: input.approvalId })).toEqual({ status: "unknown-profile" });
  });
});

describe("retention and audit over real approvals (#79)", () => {
  const DAY = 24 * 60 * MINUTE;
  const approvalEvent = async () => (await ledgerKinds()).find((event) => event.kind === "approval") as unknown as { expiresAt: string; nonce: string };
  const candidates = () => readdir(join(approvalRoot(handle), "candidates")).catch(() => [] as string[]);
  const claims = () => readdir(join(researchRoot(handle), "claims")).catch(() => [] as string[]);
  const audit = (now: number) => auditService({ known: async (name) => name === handle, retention: () => null, now: () => new Date(now) });

  it("replaces approved evidence with a tombstone 90 days after it settled, and the old approval is never usable again", async () => {
    const context = await setup();
    const input = await approved(context);
    const settled = Date.parse((await approvalEvent()).expiresAt);
    const ledger = await ledgerText();

    const before = await retainProfile(handle, { now: new Date(settled + RETENTION_POLICY.evidenceMs - 1) });
    expect(before).toMatchObject({ tombstoned: 0, unapprovedRemoved: 0, lockedKept: 0, skipped: [], error: null });
    expect(await candidates()).toEqual([sha256(jobId)]);
    // The candidate keeps its research claim, though the claim is older than 30 days.
    expect(before.researchRemoved).toBe(0);
    expect(await claims()).toContain(`${context.claimKey}.json`);

    const at = settled + RETENTION_POLICY.evidenceMs;
    expect(await retainProfile(handle, { now: new Date(at) })).toMatchObject({ tombstoned: 1, researchRemoved: 1, error: null });
    expect(await candidates()).toEqual([]);
    expect(await claims()).toEqual([]);
    // The ledger is read only: the same bytes, the approval event still there.
    expect(await ledgerText()).toBe(ledger);
    const tombstone = await readFile(new TombstoneStore(approvalRoot(handle)).path(sha256(jobId)), "utf8");
    expect(JSON.parse(tombstone)).toMatchObject({ lastRevision: 1, revisions: [{ revision: 1, payloadHash: input.payloadHash }], approvals: [{ eventId: input.eventId }], claimKeys: [context.claimKey] });
    for (const secret of [PROPOSAL.slice(0, 6), TOKEN, "Bearer", "illuwa-agent", jobId, (await approvalEvent()).nonce]) expect(tombstone).not.toContain(secret);

    // A pruned approval is refused and nothing is sent.
    context.clock.at = at;
    expect(await context.service.submit(input)).toMatchObject({ status: "refused", reasons: [{ code: "approval_stale" }] });
    expect(context.market.posts()).toHaveLength(0);
    expect(await ledgerText()).toBe(ledger);

    // The tombstone stays 365 days.
    const end = at + RETENTION_POLICY.tombstoneMs;
    expect(await retainProfile(handle, { now: new Date(end - 1) })).toMatchObject({ tombstonesRemoved: 0 });
    expect(await retainProfile(handle, { now: new Date(end) })).toMatchObject({ tombstonesRemoved: 1 });
    expect(await ledgerText()).toBe(ledger);
  });

  it("never removes a job an unknown submission locks, and flags it for review every 90 days", async () => {
    const context = await setup();
    const input = await approved(context);
    context.market.state.posts = [new TypeError("fetch failed")];
    context.market.state.listAfterPost = false;
    expect(await context.service.submit(input)).toMatchObject({ attempt: { state: "unknown_submission", locked: true } });
    await context.service.drain();
    const ledger = await ledgerText();
    const since = (await ledgerKinds()).filter((event) => event.kind === "outcome").at(-1) as unknown as { at: string };
    const last = Date.parse(since.at);

    expect(await retainProfile(handle, { now: new Date(last + 1000 * DAY) })).toMatchObject({ lockedKept: 1, tombstoned: 0, researchRemoved: 0, error: null });
    expect(await candidates()).toEqual([sha256(jobId)]);
    expect(await claims()).toContain(`${context.claimKey}.json`);
    expect(await new CandidateStore(approvalRoot(handle)).latest(jobId)).not.toBeNull();
    expect(await ledgerText()).toBe(ledger);

    const reviews = async (offset: number) => {
      const read = await audit(last + offset).read({ handle });
      return read.status === "ok" ? read.reviews.map(({ state, periods, due }) => ({ state, periods, due })) : null;
    };
    expect(await reviews(RETENTION_POLICY.reviewEveryMs - 1)).toEqual([{ state: "unknown_submission", periods: 0, due: false }]);
    expect(await reviews(RETENTION_POLICY.reviewEveryMs)).toEqual([{ state: "unknown_submission", periods: 1, due: true }]);
    expect(await reviews(2 * RETENTION_POLICY.reviewEveryMs)).toEqual([{ state: "unknown_submission", periods: 2, due: true }]);

    // Still locked after the cleanup: a new approval of the job sends nothing.
    context.clock.at = T0;
    const next = await approved(context);
    expect(await context.service.submit(next)).toMatchObject({ status: "refused", reasons: [{ code: "job_locked" }] });
    expect(context.market.posts()).toHaveLength(1);
  });

  it("leaves the ledger as it is when a cleanup is interrupted, and a later pass finishes it", async () => {
    const context = await setup();
    await approved(context);
    const at = Date.parse((await approvalEvent()).expiresAt) + RETENTION_POLICY.evidenceMs;
    const ledger = await ledgerText();

    // Stopped after the tombstone was written: the candidates are all still in place.
    const first = await retainProfile(handle, { now: new Date(at), hooks: { afterTombstone: async () => { throw new Error("crash"); } } });
    expect(first).toMatchObject({ tombstoned: 0, error: "retention_failed" });
    expect(await candidates()).toEqual([sha256(jobId)]);
    expect(await new CandidateStore(approvalRoot(handle)).latest(jobId)).not.toBeNull();
    expect(await ledgerText()).toBe(ledger);

    // Stopped after the candidates were moved aside: nothing is left under the job's own name.
    const second = await retainProfile(handle, { now: new Date(at), hooks: { afterTrash: async () => { throw new Error("crash"); } } });
    expect(second.error).toBe("retention_failed");
    expect((await candidates()).every((name) => name.startsWith(".trash-"))).toBe(true);
    expect(await new CandidateStore(approvalRoot(handle)).latest(jobId)).toBeNull();

    const third = await retainProfile(handle, { now: new Date(at) });
    expect(third).toMatchObject({ error: null, researchRemoved: 1 });
    expect(await candidates()).toEqual([]);
    expect(await ledgerText()).toBe(ledger);
    expect(context.market.posts()).toHaveLength(0);
  });

  it("shows the ledger with counts and no secret, nonce, proposal or raw market error", async () => {
    const context = await setup();
    const rejected = await approved(context);
    context.market.state.posts = [{ status: 400, body: { error: { code: "invalid_amount", message: "amount too low for agent aat_x" }, requestId: "req-9" } }];
    expect(await context.service.submit(rejected)).toMatchObject({ attempt: { state: "rejected" } });
    const conflict = await approved(context);
    context.market.state.listAfterPost = false;
    context.market.state.posts = [{ status: 409, body: { error: { code: "duplicate" } } }];
    await context.service.submit(conflict);
    await context.service.drain();

    const service = audit(T0);
    // What the daemon records as it answers: a stale approval, a failure and a missing safeguard.
    await service.observe(handle, observedKinds({ status: "refused", reasons: [{ code: "approval_stale", detail: "" }, { code: "ledger_write_failed", detail: "" }] }));
    await service.observe(handle, ["capabilityBlocked"]);
    const result = await service.read({ handle });
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.ledger).toEqual({ state: "ok" });
    expect(result.total).toBe((await ledgerKinds()).length);
    expect(result.events[0]!.kind).toBe("outcome");
    expect(result.counts).toMatchObject({ error: 2, stale: 1, conflict409: 1, capabilityBlocked: 1 });
    expect(result.recordedSince).not.toBeNull();
    const limited = await service.read({ handle, limit: 2 });
    expect(limited.status === "ok" && limited.events.map((event) => event.eventId)).toEqual(result.events.slice(0, 2).map((event) => event.eventId));

    const text = JSON.stringify(result);
    const nonces = (await ledgerKinds()).filter((event) => event.kind === "approval").map((event) => (event as unknown as { nonce: string }).nonce);
    for (const secret of [TOKEN, "Bearer", "Authorization", "authorization", "cookie", "Cookie", "amount too low", "aat_x", PROPOSAL.slice(0, 6), ...nonces]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("invalid_amount");
    expect(text).toContain("req-9");
    expect(await auditService({ known: async () => false, retention: () => null }).read({ handle: "nobody" })).toEqual({ status: "unknown-profile" });
  });

  it("reports a damaged ledger and leaves it, removing nothing", async () => {
    const context = await setup();
    await approved(context);
    const file = join(approvalRoot(handle), "ledger", LEDGER_FILE);
    await writeFile(file, `${await ledgerText()}{broken\n`);
    const damaged = await readFile(file, "utf8");
    const result = await audit(T0).read({ handle });
    expect(result).toMatchObject({ status: "ok", ledger: { state: "corrupt", line: 2 }, events: [], total: 0 });
    const summary = await retainProfile(handle, { now: new Date(T0 + 1000 * DAY) });
    expect(summary).toMatchObject({ skipped: ["ledger_corrupt"], tombstoned: 0, researchRemoved: 0, error: null });
    expect(await candidates()).toEqual([sha256(jobId)]);
    expect(await claims()).toContain(`${context.claimKey}.json`);
    expect(await readFile(file, "utf8")).toBe(damaged);
  });
});
