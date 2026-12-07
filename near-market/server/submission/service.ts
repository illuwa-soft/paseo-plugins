import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { compareDecimal, isDecimal } from "../../shared/decimal";
import {
  SUBMISSION_POLICY, unresolvedStates, type AttemptReadResult, type AttemptState, type AttemptView, type Comparison, type OutcomeBasis,
  type ReadbackFinding, type SubmitRefusalCode, type SubmitResult, type WriteGate,
} from "../../shared/submission";
import type { BindingRecord } from "../binding";
import type { Bids, BidResponse } from "../market-client";
import type { RegisteredResearch } from "../approval/candidate";
import { ApprovalLedger, approvalsOf, LedgerCorrupt, type ConsumeEvent, type LedgerEvent, type LedgerHooks, type OutcomeEvent } from "../approval/ledger";
import { BID_CONTENT_TYPE, bidPath, bidUrl, sha256Text } from "../approval/payload";
import { currentTermsReasons, inputsStaleReasons, type CurrentInputs } from "../approval/current";
import { recheckRevision, type JobReader } from "../approval/recheck";
import { evaluate, expiryOf } from "../approval/record";
import { jobFailure, ledgerRoot } from "../approval/service";
import { approvalRoot, CandidateStore, type CandidateRecord } from "../approval/store";
import { marketErrorFields } from "../recommend/collect";
import type { Workload } from "../recommend/engine";
import { StateStore } from "../state";
import { agrees, bidRowOf, bidsOnJob, classify, findingOf, settledBy, snapshotOf, type BidSnapshot } from "./compare";

/** The market calls a submission makes: the job GET, the own-bid list GET and the one bid POST. */
export interface BidMarket extends JobReader {
  bids(): Promise<Bids>;
  placeBid(jobId: string, wireBody: string): Promise<BidResponse>;
}

/** What a submission needs of one configured profile. */
export interface SubmissionProfile {
  binding(): BindingRecord | null;
  market(): Promise<BidMarket>;
  /** Whether a client uses the key the identity binding was checked with; compared in memory only. */
  sameCredential(market: BidMarket): boolean;
  /** The agent's pending bids and unfinished assignments as the poller last read them. */
  workload(): Promise<Workload>;
}

export interface SubmissionDeps {
  /** The submission switch; anything unreadable is off. */
  gate(): Promise<WriteGate>;
  profile(handle: string): Promise<SubmissionProfile | null>;
  research(handle: string, claimKey: string): Promise<RegisteredResearch | null>;
  /** The current operator inputs and rate settings, read again before the consume (PR #80, S1). */
  inputs(handle: string): Promise<CurrentInputs>;
  root?(handle: string): string;
  now?(): Date;
  /** Test seam for the waits between re-reads of the agent's own bids. */
  sleep?(ms: number): Promise<void>;
  /** Test seam for the ledger's write path. */
  ledgerHooks?: LedgerHooks;
}

type Reason = { code: SubmitRefusalCode; detail: string };
const refused = (...reasons: Reason[]): SubmitResult => ({ status: "refused", reasons });
const refuse = (code: SubmitRefusalCode, detail: string): SubmitResult => refused({ code, detail });
const isCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;
const STOPPING = "플러그인이 멈추는 중이라 보내지 않습니다. 다시 시작한 뒤 상태를 확인하세요";

const staleText: Record<string, string> = {
  revision_changed: "승인 뒤 새 revision", candidate_store_corrupt: "승인 후보 저장소 손상", identity_not_verified: "명의 미확인",
  credential_changed: "키·명의 변경", policy_changed: "정책 버전 변경", clock_unknown: "시각 확인 불가",
};

/** An outcome that could not be written within the outcome-write deadline; the attempt stays `submitting`. */
export class OutcomeNotRecorded extends Error {
  constructor(readonly attemptId: string, cause: unknown) { super(`outcome_not_recorded:${attemptId}`, { cause }); }
}

/** The consume event of an approval event, if one was written. */
function consumeOf(events: LedgerEvent[], approvalEventId: string): ConsumeEvent | null {
  for (const event of events) if (event.kind === "consume" && event.approvalEventId === approvalEventId) return event;
  return null;
}

/** The latest outcome of an attempt; null while it is still `submitting`. */
function outcomeOf(events: LedgerEvent[], attemptId: string): OutcomeEvent | null {
  let last: OutcomeEvent | null = null;
  for (const event of events) if (event.kind === "outcome" && event.attemptId === attemptId) last = event;
  return last;
}

const stateOf = (events: LedgerEvent[], consume: ConsumeEvent): AttemptState => outcomeOf(events, consume.attemptId)?.state ?? "submitting";

/** An attempt of the same job and agent that still keeps the job locked. */
function unresolvedFor(events: LedgerEvent[], jobId: string, agentId: string): ConsumeEvent | null {
  for (const event of events) {
    if (event.kind === "consume" && event.jobId === jobId && event.principal.agentId === agentId && unresolvedStates.includes(stateOf(events, event))) return event;
  }
  return null;
}

/**
 * Bid submission (#78). Off unless the submission switch is `pilot` for exactly this job. Under the
 * pilot it holds a durable lock on the job and agent, compares-and-sets on the approval event,
 * rebuilds the payload from a fresh GET with the verified key, re-checks the terms, reads every page
 * of the agent's own bids for a duplicate and writes the consume event (state `submitting`) to the
 * ledger, synced, before it posts the stored wire body once. Any failure before that write sends
 * nothing. The answer is classified, and an unclear one is settled only by re-reading the agent's
 * own bids, 1, 5 and 15 seconds later, under the same lock: nothing is ever sent twice.
 */
export function submissionService(deps: SubmissionDeps) {
  const root = deps.root ?? approvalRoot;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ledgerOf = (handle: string) => new ApprovalLedger(ledgerRoot(root(handle)), deps.ledgerHooks);
  const lockOf = (handle: string, jobId: string, agentId: string) =>
    new StateStore(join(root(handle), "submit-locks", sha256Text(`${jobId}\u0000${agentId}`)));
  /** Submissions running in this process, by profile and approval event; a second click joins the first. */
  const pending = new Map<string, Promise<SubmitResult>>();
  /** Attempts this process is still posting or re-reading for. */
  const active = new Set<string>();
  /** Attempts found `submitting` after a restart that this process is re-reading for. */
  const recovering = new Set<string>();
  const background = new Set<Promise<unknown>>();
  /**
   * Set once the plugin stops: no new submission starts, no restart re-read begins, and a running
   * re-read skips its remaining waits, so stopping is bounded by requests already in flight.
   */
  let stopping = false;
  let wake!: () => void;
  const stopped = new Promise<void>((resolve) => { wake = resolve; });
  const pause = (ms: number) => Promise.race([sleep(ms), stopped]);

  function viewOf(events: LedgerEvent[], consume: ConsumeEvent): AttemptView {
    const outcome = outcomeOf(events, consume.attemptId);
    const state = outcome?.state ?? "submitting";
    return {
      attemptId: consume.attemptId, approvalEventId: consume.approvalEventId, approvalId: consume.approvalId, jobId: consume.jobId,
      revision: consume.revision, payloadHash: consume.payloadHash, state, basis: outcome?.basis ?? null,
      startedAt: consume.at, updatedAt: outcome?.at ?? consume.at, request: consume.request,
      httpStatus: outcome?.httpStatus ?? null, marketError: outcome?.marketError ?? null, bidId: outcome?.bidId ?? null,
      comparisons: outcome?.comparisons ?? [], reconcile: outcome?.reconcile ?? null,
      locked: unresolvedStates.includes(state), active: active.has(consume.attemptId) || recovering.has(consume.attemptId),
    };
  }

  async function currentView(handle: string, consume: ConsumeEvent): Promise<AttemptView> {
    try { return viewOf(await ledgerOf(handle).read(), consume); }
    catch { return viewOf([consume], consume); }
  }

  /**
   * Appends an outcome (#87). A busy lock or a failed write is retried with the same event, so a
   * write that landed before failing is not appended twice, for up to the outcome-write deadline.
   * If it still cannot be written it throws: the attempt stays `submitting`, consumed and locked,
   * and is only ever settled by re-reading the agent's own bids, never by sending again.
   */
  async function record(handle: string, outcome: Omit<OutcomeEvent, "schema" | "kind" | "eventId" | "at">): Promise<void> {
    const event: OutcomeEvent = { schema: "bid-attempt-v1", kind: "outcome", eventId: randomUUID(), at: now().toISOString(), ...outcome };
    const ledger = ledgerOf(handle);
    const { firstRetryMs, maxRetryMs, deadlineMs } = SUBMISSION_POLICY.outcomeWrite;
    let waited = 0;
    for (let delay: number = firstRetryMs; ; delay = Math.min(delay * 2, maxRetryMs)) {
      try {
        await ledger.transact((events) => ({ event: events.some((known) => known.eventId === event.eventId) ? null : event, value: null }), { lockRetries: 0 });
        return;
      } catch (error) {
        if (error instanceof LedgerCorrupt || waited >= deadlineMs) throw new OutcomeNotRecorded(outcome.attemptId, error);
      }
      await sleep(delay);
      waited += delay;
    }
  }

  /** One read of the agent's own bids on the job; `unreadable` when the list could not be read whole. */
  async function readBack(market: BidMarket, snapshot: BidSnapshot): Promise<ReturnType<typeof findingOf> | { found: "unreadable"; row: null; comparison: null }> {
    try {
      const bids = await market.bids();
      if (bids.bids.length < bids.total) return { found: "unreadable", row: null, comparison: null };
      return findingOf(bidsOnJob(bids.bids, snapshot.jobId), snapshot);
    } catch { return { found: "unreadable", row: null, comparison: null }; }
  }

  /**
   * Re-reads the agent's own bids 1, 5 and 15 seconds apart until one agreeing or differing bid
   * shows. Absence never proves a failure: after the last read the attempt stays unknown and locked.
   */
  async function reconcile(handle: string, consume: ConsumeEvent, market: BidMarket, snapshot: BidSnapshot, basis: OutcomeBasis, last: { httpStatus: number | null; marketError: OutcomeEvent["marketError"] }) {
    let found: ReadbackFinding = "none";
    let reads = 0;
    for (const delay of SUBMISSION_POLICY.reconcileDelaysMs) {
      if (stopping) break;
      await pause(delay);
      if (stopping) break;
      reads += 1;
      const read = await readBack(market, snapshot);
      found = read.found;
      const state = settledBy(read.found);
      if (state) {
        await record(handle, { attemptId: consume.attemptId, state, basis, ...last, bidId: read.row?.bidId ?? null,
          comparisons: read.comparison ? [read.comparison] : [], reconcile: { reads, found } });
        return;
      }
    }
    await record(handle, { attemptId: consume.attemptId, state: "unknown_submission", basis, ...last, bidId: null, comparisons: [], reconcile: { reads, found } });
  }

  /**
   * Posts once and settles the answer. Returns once the first classification is written; an
   * unclear answer goes on being re-read through `rest`, which the caller keeps under the lock.
   */
  async function post(handle: string, consume: ConsumeEvent, market: BidMarket, record_: CandidateRecord, snapshot: BidSnapshot): Promise<{ rest: Promise<void> | null }> {
    let response: BidResponse | null = null;
    try { response = await market.placeBid(consume.jobId, record_.wireBody); } catch { response = null; }
    const httpStatus = response?.status ?? null;
    const marketError = response && response.status !== 201 ? marketErrorFields(response.text) : null;
    const last = { httpStatus, marketError };
    const base = { attemptId: consume.attemptId, ...last };
    const unknown = async (basis: OutcomeBasis, comparisons: Comparison[], found: ReadbackFinding | null) => {
      await record(handle, { ...base, state: "unknown_submission", basis, bidId: null, comparisons, reconcile: found === null ? null : { reads: 0, found } });
      return { rest: reconcile(handle, consume, market, snapshot, "reconcile", last) };
    };
    if (!response) return unknown("response", [], null);

    const classified = classify(response, snapshot);
    if (classified.kind === "created") {
      // The response and a re-read of the agent's own bids must both show the approved bid.
      const responseComparison = classified.comparison!;
      let readComparison: Comparison | null = null;
      try {
        const bids = await market.bids();
        const row = classified.bidId === null ? null : bids.bids.map(bidRowOf).find((bid) => bid.bidId === classified.bidId) ?? null;
        if (row) readComparison = findingOf([row], snapshot).comparison;
      } catch { readComparison = null; }
      const confirmed = classified.bidId !== null && agrees(responseComparison) && readComparison !== null && agrees(readComparison);
      await record(handle, { ...base, state: confirmed ? "confirmed_submitted" : "sent_unverified", basis: "response", bidId: classified.bidId,
        comparisons: readComparison ? [responseComparison, readComparison] : [responseComparison], reconcile: null });
      return { rest: null };
    }
    if (classified.kind === "conflict") {
      const read = await readBack(market, snapshot);
      const state = settledBy(read.found);
      if (state) {
        await record(handle, { ...base, state, basis: "conflict_readback", bidId: read.row?.bidId ?? null,
          comparisons: read.comparison ? [read.comparison] : [], reconcile: { reads: 1, found: read.found } });
        return { rest: null };
      }
      return unknown("conflict_readback", [], read.found);
    }
    if (classified.kind === "rejected") {
      await record(handle, { ...base, state: "rejected", basis: "response", bidId: null, comparisons: [], reconcile: null });
      return { rest: null };
    }
    return unknown("response", [], null);
  }

  type Pilot = Extract<WriteGate, { mode: "pilot" }>;
  type Input = { handle: string; approvalId: string; eventId: string; revision: number; payloadHash: string };

  async function readLedger(handle: string): Promise<{ ok: true; events: LedgerEvent[] } | { ok: false; result: SubmitResult }> {
    try { return { ok: true, events: await ledgerOf(handle).read() }; }
    catch (error) {
      const detail = error instanceof LedgerCorrupt ? `승인 원장 ${error.line}번째 줄을 읽지 못했습니다` : "승인 원장을 읽지 못했습니다";
      return { ok: false, result: refuse("ledger_corrupt", `${detail}. 파일은 그대로 두었고 아무것도 보내지 않았습니다`) };
    }
  }

  /** How far a locked submission got, so an unexpected error can be answered truthfully. */
  type Progress = { entered: boolean; consume: ConsumeEvent | null };

  /** Steps 2 to 7, under the job and agent lock. `settle` is told the RPC result as soon as it is known. */
  async function locked(input: Input, profile: SubmissionProfile, progress: Progress, settle: (result: SubmitResult) => void): Promise<SubmitResult> {
    progress.entered = true;
    if (stopping) return refuse("submit_busy", STOPPING);
    const at = now();
    if (!Number.isFinite(at.getTime())) return refuse("clock_unknown", "현재 시각을 확인하지 못했습니다");
    const ledger = ledgerOf(input.handle);

    // 2. Compare-and-set on the approval event: it exists, matches, is unconsumed and still approved.
    const read = await readLedger(input.handle);
    if (!read.ok) return read.result;
    const event = approvalsOf(read.events).find((candidate) => candidate.eventId === input.eventId);
    if (!event) return refuse("approval_not_found", "승인 기록을 찾지 못했습니다");
    const consumed = consumeOf(read.events, event.eventId);
    if (consumed) return { status: "attempt", created: false, attempt: viewOf(read.events, consumed) };
    const binding = profile.binding();
    const agentId = event.principal.agentId;
    const locking = unresolvedFor(read.events, event.jobId, agentId);
    if (locking) return refuse("job_locked", `이 잡의 이전 제출 시도 ${locking.attemptId.slice(0, 8)}이 결과 불명이거나 승인 내용과 맞는지 확인되지 않아 새로 보내지 않습니다. 시장 화면에서 확인하세요`);
    let record_: CandidateRecord | null;
    try { record_ = await new CandidateStore(root(input.handle), now).latest(event.jobId); }
    catch { return refuse("candidate_store_corrupt", "저장된 승인 후보를 검증하지 못했습니다. 파일은 그대로 두었습니다"); }
    const view = evaluate(event, { latest: record_ && { revision: record_.revision, payloadHash: record_.payloadHash }, binding, now: at });
    if (view.state === "stale") return refuse("approval_stale", `승인이 무효입니다: ${view.staleReasons.map((reason) => staleText[reason] ?? reason).join(", ")}. 다시 준비해 승인하세요`);
    if (view.state === "expired") return refuse("approval_expired", `승인이 ${event.expiresAt}에 만료되었습니다. 다시 승인하세요`);
    if (!record_) return refuse("approval_stale", "승인 후보를 찾지 못했습니다");
    const candidate = record_;

    // 3. A fresh GET with the verified key rebuilds the same payload hash.
    const checked = await recheckRevision<BidMarket>({
      record: candidate, binding, at, failure: jobFailure,
      research: () => deps.research(input.handle, candidate.preview.research.claimKey),
      market: () => profile.market(),
      sameCredential: (market) => profile.sameCredential(market),
      current: () => deps.inputs(input.handle),
    });
    if (!checked.ok) return refused(...checked.reasons);
    const { market } = checked;
    const request = candidate.content.request as { method?: unknown; path?: unknown; bodySha256?: unknown };
    if (request.method !== "POST" || request.path !== bidPath(event.jobId) || request.bodySha256 !== sha256Text(candidate.wireBody)
      || checked.candidate.wireBody !== candidate.wireBody) {
      return refuse("request_mismatch", "보낼 요청이 승인된 경로·본문 해시와 다릅니다");
    }

    // 4. The terms hold now: job open, verifiable result, deadlines, capacity and net payout.
    const preview = checked.candidate.preview;
    const reasons: Reason[] = [];
    if (preview.jobStatus !== "open") reasons.push({ code: "job_not_open", detail: `공고 상태가 open이 아닙니다(${preview.jobStatus ?? "없음"})` });
    if (preview.requiresVerifiable === true && !preview.verifiableOffered) reasons.push({ code: "verifiable_required", detail: "검증 가능 결과가 필요한 공고인데 제공하지 않는 입찰입니다" });
    const expiry = expiryOf(at, preview);
    if (!expiry.ok) reasons.push({ code: expiry.code, detail: expiry.detail });
    let workload: Workload | null = null;
    try { workload = await profile.workload(); } catch { workload = null; }
    const approvedCapacity = capacityReasons(checked.research, workload, event.jobId);
    // Capacity and the net low are computed again from the current inputs, settings and workload (PR #80, S1).
    const recomputed = currentTermsReasons(checked.job, event.jobId, checked.current!, workload, at);
    reasons.push(...(approvedCapacity.length > 0 ? approvedCapacity : recomputed.capacity));
    const net = preview.netLow;
    if (net === null || !isDecimal(net) || compareDecimal(net, "0") <= 0) reasons.push({ code: "net_payout_unconfirmed", detail: `최저 순수령액이 0보다 크지 않거나 없습니다(${net ?? "없음"})` });
    else reasons.push(...recomputed.net);
    if (reasons.length > 0) return refused(...reasons);

    // 5. No bid of this agent on the job, across every page of its own bids.
    let bids: Bids;
    try { bids = await market.bids(); }
    catch { return refuse("bids_unavailable", "내 입찰 목록을 읽지 못해 중복을 확인하지 못했습니다"); }
    if (bids.bids.length < bids.total) return refuse("bids_unavailable", `내 입찰 목록을 일부만 받았습니다(${bids.bids.length}/${bids.total})`);
    const existing = bidsOnJob(bids.bids, event.jobId);
    if (existing.length > 0) return refuse("duplicate_bid", `이 잡에 이미 내 입찰이 있습니다(${existing.map((row) => row.bidId ?? "bidId 없음").join(", ")})`);

    // 5b. The own-bid read may have taken a while: the operator inputs, the rate settings and the
    // workload are read again before the locks and checked the same way (PR #80, S1), so a change
    // made during the market reads is refused without taking a lock. This is not the last read of
    // the inputs and settings: the consume decision in step 6 reads them once more (S1-race).
    const late = await deps.inputs(input.handle);
    let lateWorkload: Workload | null = null;
    try { lateWorkload = await profile.workload(); } catch { lateWorkload = null; }
    const lateAt = now();
    const lateStale = inputsStaleReasons(checked.research.bundle, late);
    if (lateStale.length > 0) return refused(...lateStale);
    const lateTerms = currentTermsReasons(checked.job, event.jobId, late, lateWorkload, lateAt);
    const lateCapacity = capacityReasons(checked.research, lateWorkload, event.jobId);
    const lateReasons = [...(lateCapacity.length > 0 ? lateCapacity : lateTerms.capacity), ...lateTerms.net];
    if (lateReasons.length > 0) return refused(...lateReasons);

    // 6. Consume the approval and record `submitting`, synced, in the same ledger. Everything above
    // may have taken a while (job GET, every page of own bids), so the clock, the approval expiry,
    // the job deadlines, the switch, the latest revision, the operator inputs and rate settings, the
    // identity binding and the held key are read again here, right before. The job's candidate lock is held around the ledger transaction
    // (order: submit lock -> job candidate lock -> ledger lock, see withJobLock), so no revision can
    // be saved between the latest-revision check and the consume write (PR #80, F1).
    const requestOf: ConsumeEvent["request"] = { method: "POST", url: bidUrl(event.jobId), contentType: BID_CONTENT_TYPE, bodySha256: sha256Text(candidate.wireBody) };
    const consumeId = randomUUID();
    const store = new CandidateStore(root(input.handle), now);
    let written: { created: true; consume: ConsumeEvent } | { created: false; result: SubmitResult };
    let jobLocked = false;
    try {
      written = await store.locked(event.jobId, () => { jobLocked = true; return ledger.transact<typeof written>(async (events) => {
        const already = consumeOf(events, event.eventId);
        if (already) return { event: null, value: { created: false, result: { status: "attempt", created: false, attempt: viewOf(events, already) } } };
        const other = unresolvedFor(events, event.jobId, agentId);
        if (other) return { event: null, value: { created: false, result: refuse("job_locked", `이 잡의 이전 제출 시도 ${other.attemptId.slice(0, 8)}의 결과가 확인되지 않았습니다`) } };
        const no = (result: SubmitResult) => ({ event: null, value: { created: false as const, result } });
        if (stopping) return no(refuse("submit_busy", STOPPING));
        // The clock, the approval expiry and the job deadlines, read at a given moment.
        const timeRefusal = (t: Date): SubmitResult | null => {
          if (!Number.isFinite(t.getTime())) return refuse("clock_unknown", "현재 시각을 확인하지 못했습니다");
          if (t.getTime() >= Date.parse(event.expiresAt)) return refuse("approval_expired", `확인하는 동안 승인이 ${event.expiresAt}에 만료되었습니다. 다시 승인하세요`);
          const deadline = expiryOf(t, preview);
          return deadline.ok ? null : refuse(deadline.code, deadline.detail);
        };
        // An early check, so an approval already expired is refused without the reads below.
        const early = timeRefusal(now());
        if (early) return no(early);
        let gate: WriteGate;
        try { gate = await deps.gate(); } catch { gate = { mode: "off", reason: "settings_unreadable" }; }
        if (gate.mode !== "pilot") return no({ status: "writes_disabled", reason: gate.reason });
        if (gate.pilotJobId !== event.jobId) return no(refuse("pilot_job_mismatch", "확인하는 동안 파일럿 잡 설정이 바뀌어 보내지 않습니다"));
        // The latest revision is read under the job's candidate lock, which a save needs too.
        let current: CandidateRecord | null;
        try { current = await store.latest(event.jobId); }
        catch { return no(refuse("candidate_store_corrupt", "확인하는 동안 승인 후보를 검증하지 못했습니다. 파일은 그대로 두었고 보내지 않았습니다")); }
        // The operator inputs and the rate settings, then the workload, read as the last awaits (PR #80, S1-race). Neither
        // shares a lock with the consume: an inputs save is a file linked into place by the
        // recommendation service, and the rate settings are a host settings document the host writes
        // itself (its change subscription is notified after the write, with no ordering against a
        // read). So instead of serializing the writers, the inputs revision and the settings hash
        // (with the Myself commitments) are compared with the research's own, synchronously below,
        // on this read. Any save or settings write that completed before it is seen and refuses;
        // one that completes after it is ordered after the consume, like a change made after the POST.
        let final: CurrentInputs;
        try { final = await deps.inputs(input.handle); } catch { final = { inputs: null, settings: null }; }
        // The poller's workload, read again for the same reason: a bid or assignment it picked up while
        // the locks were awaited counts, and an unreadable or incomplete read refuses.
        let finalWorkload: Workload | null;
        try { finalWorkload = await profile.workload(); } catch { finalWorkload = null; }
        // No await from here to the returned event: the clock is read once more after the last await
        // (the switch, latest-revision, inputs and workload reads may have taken a while), and that one time
        // decides the approval expiry, the job deadlines, the capacity, `evaluate` and the consume's
        // `at`. The binding and the held key are the poller's current in-memory values at the moment
        // the consume is decided.
        const t = now();
        const lapsed = timeRefusal(t);
        if (lapsed) return no(lapsed);
        const finalStale = inputsStaleReasons(checked.research.bundle, final);
        if (finalStale.length > 0) return no(refused(...finalStale));
        // Same rule as step 5b: the approved capacity first, the recomputed one only when it holds.
        const finalCapacity = capacityReasons(checked.research, finalWorkload, event.jobId);
        const finalTerms = currentTermsReasons(checked.job, event.jobId, final, finalWorkload, t);
        const finalReasons = [...(finalCapacity.length > 0 ? finalCapacity : finalTerms.capacity), ...finalTerms.net];
        if (finalReasons.length > 0) return no(refused(...finalReasons));
        if (!profile.sameCredential(market)) return no(refuse("credential_changed", "확인하는 동안 명의를 확인한 키가 바뀌어 보내지 않습니다. 명의 재확인 뒤 다시 승인하세요"));
        const fresh = evaluate(event, { latest: current && { revision: current.revision, payloadHash: current.payloadHash }, binding: profile.binding(), now: t });
        if (fresh.state === "stale") return no(refuse("approval_stale", `확인하는 동안 승인이 무효가 되었습니다: ${fresh.staleReasons.map((reason) => staleText[reason] ?? reason).join(", ")}. 다시 준비해 승인하세요`));
        const consume: ConsumeEvent = {
          schema: "bid-attempt-v1", kind: "consume", eventId: consumeId, approvalEventId: event.eventId, approvalId: event.approvalId,
          revision: event.revision, payloadHash: event.payloadHash, jobId: event.jobId, attemptId: randomUUID(),
          principal: { agentId, credentialBindingId: event.principal.credentialBindingId }, at: t.toISOString(), state: "submitting", request: requestOf,
        };
        return { event: consume, value: { created: true, consume } };
      }); });
    } catch (error) {
      // The job's candidate lock was never taken: nothing was decided or written.
      if (!jobLocked) {
        return isCode(error, "EEXIST")
          ? refuse("submit_busy", "같은 잡의 승인 후보를 다른 작업이 쓰는 중이라 보내지 않았습니다. 잠시 뒤 다시 시도하세요")
          : refuse("lock_failed", "승인 후보 잠금을 만들지 못해 보내지 않았습니다");
      }
      if (error instanceof LedgerCorrupt) return refuse("ledger_corrupt", `승인 원장 ${error.line}번째 줄을 읽지 못했습니다. 아무것도 보내지 않았습니다`);
      // The line may have landed although a later step failed (the directory sync after the rename):
      // read back. A consume that is there is the attempt; it is never posted from here, so it stays
      // `submitting` and is only ever re-read.
      let after: LedgerEvent[] | null = null;
      try { after = await ledger.read(); } catch { after = null; }
      const landed = after?.find((candidate): candidate is ConsumeEvent => candidate.kind === "consume" && candidate.eventId === consumeId) ?? null;
      if (after && landed) {
        progress.consume = landed;
        return { status: "attempt", created: true, attempt: viewOf(after, landed) };
      }
      return refuse("ledger_write_failed", after
        ? "승인 원장에 제출 시작을 기록하지 못해 보내지 않았습니다. 기존 기록은 그대로입니다"
        : "승인 원장에 제출 시작을 기록했는지 확인하지 못해 보내지 않았습니다. 상태 새로고침으로 확인하세요");
    }
    if (!written.created) return written.result;
    const { consume } = written;
    progress.consume = consume;

    // 7. One POST.
    active.add(consume.attemptId);
    try {
      const { rest } = await post(input.handle, consume, market, candidate, snapshotOf(candidate.preview));
      const first: SubmitResult = { status: "attempt", created: true, attempt: await currentView(input.handle, consume) };
      settle(first);
      if (rest) await rest;
      return first;
    } finally { active.delete(consume.attemptId); }
  }

  /** The capacity the research was approved under still holds: confirmed then, no new work since. */
  function capacityReasons(research: RegisteredResearch, workload: Workload | null, jobId: string): Reason[] {
    const capacity = research.bundle.capacity;
    const gate = research.bundle.recommendation.candidate?.gateResults.find((result) => result.id === "schedule_capacity");
    if (!capacity.capacityComplete || gate?.status !== "pass") {
      return [{ code: "capacity_unconfirmed", detail: `조사 당시 용량 확인이 끝나지 않았습니다(capacityComplete=${capacity.capacityComplete}, 일정·용량 게이트 ${gate?.status ?? "없음"})` }];
    }
    if (!workload?.complete) return [{ code: "capacity_unconfirmed", detail: `지금 입찰·배정 목록이 불완전합니다(${workload?.reason ?? "조회 실패"})` }];
    const keyOf = (item: Workload["items"][number]) => item.jobId ?? `ref:${item.ref}`;
    const known = new Set((capacity.workload?.items ?? []).map(keyOf));
    const added = workload.items.filter((item) => item.jobId !== jobId && !known.has(keyOf(item)));
    if (added.length > 0) return [{ code: "capacity_changed", detail: `조사 뒤 입찰·배정이 늘었습니다(${added.map(keyOf).join(", ")}). 다시 조사·승인하세요` }];
    return [];
  }

  async function begin(input: Input, profile: SubmissionProfile, gate: Pilot): Promise<SubmitResult> {
    const read = await readLedger(input.handle);
    if (!read.ok) return read.result;
    const event = approvalsOf(read.events).find((candidate) => candidate.eventId === input.eventId);
    if (!event) return refuse("approval_not_found", "승인 기록을 찾지 못했습니다");
    if (event.approvalId !== input.approvalId || event.revision !== input.revision || event.payloadHash !== input.payloadHash) {
      return refuse("approval_mismatch", "요청한 승인 기록의 approvalId·revision·payloadHash가 원장과 다릅니다");
    }
    const consumed = consumeOf(read.events, event.eventId);
    if (consumed) return { status: "attempt", created: false, attempt: viewOf(read.events, consumed) };
    if (event.jobId !== gate.pilotJobId) return refuse("pilot_job_mismatch", "파일럿으로 지정한 잡이 아니어서 보내지 않습니다");
    const binding = profile.binding();
    if (binding?.status !== "verified" || binding.agentId === null) return refuse("identity_needs_check", "에이전트 명의가 verified가 아니어서 보내지 않습니다");

    // 1. The durable lock on job and agent; a live holder refuses at once instead of waiting.
    let resolve!: (result: SubmitResult) => void;
    const answered = new Promise<SubmitResult>((done) => { resolve = done; });
    const progress: Progress = { entered: false, consume: null };
    let finished: SubmitResult | null = null;
    const work = lockOf(input.handle, event.jobId, event.principal.agentId)
      .locked(async () => { finished = await locked(input, profile, progress, resolve); return finished; })
      .then(resolve, async (error: unknown) => {
        // The submission itself ended (only releasing the lock failed): its answer stands.
        if (finished) return resolve(finished);
        // Past the consume write the attempt exists: show it, never a refusal that says nothing was sent.
        if (progress.consume) return resolve({ status: "attempt", created: true, attempt: await currentView(input.handle, progress.consume) });
        if (progress.entered) return resolve(refuse("precheck_failed", "보내기 전 확인 중 예상하지 못한 오류가 나서 보내지 않았습니다"));
        resolve(isCode(error, "EEXIST")
          ? refuse("submit_busy", "같은 잡의 다른 제출이나 결과 확인이 진행 중입니다. 잠시 뒤 상태를 확인하세요")
          : refuse("lock_failed", "제출 잠금을 만들지 못해 보내지 않았습니다"));
      });
    background.add(work);
    void work.finally(() => background.delete(work));
    return answered;
  }

  async function submit(input: Input): Promise<SubmitResult> {
    const profile = await deps.profile(input.handle);
    if (!profile) return { status: "unknown-profile" };
    let gate: WriteGate;
    try { gate = await deps.gate(); } catch { gate = { mode: "off", reason: "settings_unreadable" }; }
    if (gate.mode !== "pilot") return { status: "writes_disabled", reason: gate.reason };
    if (stopping) return refuse("submit_busy", STOPPING);
    const key = `${input.handle}\u0000${input.eventId}`;
    const running = pending.get(key);
    if (running) return running.then((result) => result.status === "attempt" ? { ...result, created: false } : result);
    const started = begin(input, profile, gate).finally(() => pending.delete(key));
    pending.set(key, started);
    return started;
  }

  /**
   * After a restart, an attempt still `submitting` may or may not have reached the market. It is
   * only ever re-read, under the same lock, and never posted again.
   */
  function recover(handle: string, profile: SubmissionProfile, consume: ConsumeEvent): void {
    if (stopping || active.has(consume.attemptId) || recovering.has(consume.attemptId)) return;
    recovering.add(consume.attemptId);
    const work = lockOf(handle, consume.jobId, consume.principal.agentId).locked(async () => {
      const read = await ledgerOf(handle).read();
      if (stateOf(read, consume) !== "submitting") return;
      const market = await profile.market();
      if (!profile.sameCredential(market)) return;
      const record_ = await new CandidateStore(root(handle), now).read(consume.jobId, consume.revision);
      await reconcile(handle, consume, market, snapshotOf(record_.preview), "restart", { httpStatus: null, marketError: null });
    }).catch(() => {}).finally(() => { recovering.delete(consume.attemptId); background.delete(work); });
    background.add(work);
  }

  async function attempt(input: { handle: string; approvalId: string }): Promise<AttemptReadResult> {
    const profile = await deps.profile(input.handle);
    if (!profile) return { status: "unknown-profile" };
    let events: LedgerEvent[];
    try { events = await ledgerOf(input.handle).read(); } catch { return { status: "ledger_corrupt" }; }
    let latest: ConsumeEvent | null = null;
    for (const event of events) if (event.kind === "consume" && event.approvalId === input.approvalId) latest = event;
    if (!latest) return { status: "none" };
    if (stateOf(events, latest) === "submitting") recover(input.handle, profile, latest);
    return { status: "attempt", attempt: viewOf(events, latest) };
  }

  /** Test seam: waits until every background post and re-read has finished. */
  async function drain(): Promise<void> {
    while (background.size > 0) await Promise.allSettled([...background]);
  }

  /** Stops starting new work, cuts re-read waits short and waits for what is already in flight. */
  async function stop(): Promise<void> {
    stopping = true;
    wake();
    await drain();
  }

  return { submit, attempt, drain, stop };
}
