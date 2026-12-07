import { randomUUID } from "node:crypto";
import { APPROVAL_POLICY_VERSION, type ApprovalApproveResult, type ApprovalPrepareResult, type ApprovalTerms, type ApprovalView, type ApproveRefusalCode } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import { ZodError } from "zod";
import { MarketError, TokenInvalid, VaultLocked } from "../market-client";
import { buildCandidate, type JobRead, type RegisteredResearch } from "./candidate";
import { sha256Text } from "./payload";
import { approvalIdOf, approvalRoot, CandidateStore, type CandidateRecord } from "./store";
import { ApprovalLedger, LEDGER_FILE, LedgerCorrupt, type ApprovalEvent, type LedgerHooks } from "./ledger";
import { NonceBook, handleMatches } from "./nonce";
import { evaluate, expiryOf, latestOf, type LatestCandidate } from "./record";
import { join, relative } from "node:path";
import { workerRoot } from "../poller";

/** The job GET the preparation reads; it is the only market call this service can make. */
export interface JobReader { job(id: string): Promise<{ job: Record<string, unknown>; raw: string }> }

/** What preparation needs of one configured profile. */
export interface ApprovalProfile {
  /** The key's identity binding as the poller last checked it. */
  binding(): BindingRecord | null;
  /** A read-only market client for the profile's key. */
  market(): Promise<JobReader>;
}

export interface ApprovalDeps {
  profile(handle: string): Promise<ApprovalProfile | null>;
  /** The registered research result (#75) of a claim and the bundle it ran on. */
  research(handle: string, claimKey: string): Promise<RegisteredResearch | null>;
  root?(handle: string): string;
  now?(): Date;
  /** Test seam for the ledger's write path. */
  ledgerHooks?: LedgerHooks;
}

/** A profile's approval ledger directory, beside its candidates. */
export function ledgerRoot(approvalDirectory: string): string { return join(approvalDirectory, "ledger"); }

/** The terms a stored revision was prepared with, to build it again from fresh reads. */
function termsOf(record: CandidateRecord): ApprovalTerms {
  const bid = record.content.bid as { amount: string; slaSeconds: number; verifiableOffered: boolean; validUntil: { state: string; value?: unknown } };
  return {
    amount: bid.amount, slaSeconds: bid.slaSeconds, verifiableOffered: bid.verifiableOffered,
    ...(bid.validUntil.state === "value" ? { validUntil: String(bid.validUntil.value) } : {}),
  };
}

// The connection id is made by the client; only a bounded plain token is accepted.
const APPROVER_PART = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Why the job could not be read. Every text is a constant or an HTTP status: nothing is taken from
 * the key, the vault output, an error message or the response body.
 */
export function jobFailure(error: unknown): string {
  if (error instanceof VaultLocked) return "Bitwarden 보관함이 잠겨 잡을 조회하지 못했습니다";
  if (error instanceof TokenInvalid) return "Bitwarden의 에이전트 키 형식이 올바르지 않아 잡을 조회하지 않았습니다";
  if (error instanceof Error && error.message === "vault_item_unavailable") return "Bitwarden에서 에이전트 키 항목을 읽지 못해 잡을 조회하지 않았습니다";
  if (error instanceof MarketError) return `잡 조회 HTTP ${error.status}`;
  if (error instanceof ZodError || error instanceof SyntaxError) return "잡 조회 응답 형식 오류(JSON이 아니거나 jobId 없음)";
  return "잡 조회 실패(네트워크 또는 시간 초과)";
}

/**
 * Approval preparation (#76) and approval recording (#77). Preparation reads one job with GET, the
 * identity binding and a registered research result, writes an immutable approved-bid-v1 candidate
 * revision and issues a one-time nonce for it. Approval records one event in the profile's
 * append-only ledger after checking the nonce, the re-typed amount and @handle, the stored revision,
 * the identity and a fresh job GET. Neither ever calls a market write API.
 */
export function approvalService(deps: ApprovalDeps) {
  const root = deps.root ?? approvalRoot;
  const now = deps.now ?? (() => new Date());
  const nonces = new NonceBook();
  const ledgerOf = (handle: string) => new ApprovalLedger(ledgerRoot(root(handle)), deps.ledgerHooks);
  /** Where the damaged ledger is, relative to PASEO_HOME, and how to recover (README, approval ledger). */
  const ledgerCorruptDetail = (handle: string, line: number) => {
    const file = relative(join(workerRoot(), "..", ".."), join(ledgerRoot(root(handle)), LEDGER_FILE));
    return `승인 원장 ${file}의 ${line}번째 줄을 읽지 못했습니다. 파일은 그대로 두었고 승인을 기록하지 않았습니다. `
      + `복구: 데몬 정지 → 파일을 ${LEDGER_FILE}.corrupt-<시각>으로 이동 → 다시 승인(기존 승인은 무효)`;
  };

  async function readJob(profile: ApprovalProfile, jobId: string): Promise<JobRead> {
    try {
      const read = await (await profile.market()).job(jobId);
      return { ok: true, job: read.job, rawSha256: sha256Text(read.raw) };
    }
    catch (error) { return { ok: false, detail: jobFailure(error) }; }
  }

  async function prepare(input: { handle: string; claimKey: string; terms: ApprovalTerms }): Promise<ApprovalPrepareResult> {
    const profile = await deps.profile(input.handle);
    if (!profile) return { status: "unknown-profile" };
    const research = await deps.research(input.handle, input.claimKey);
    if (!research) return { status: "refused", reasons: [{ code: "research_not_found", detail: "등록된 조사 결과가 없습니다" }] };

    const jobId = research.bundle.job.jobId;
    const built = buildCandidate({ research, binding: profile.binding(), job: await readJob(profile, jobId), terms: input.terms, now: now() });
    if (!built.ok) return { status: "refused", reasons: built.reasons };

    const approvalId = approvalIdOf(input.handle, jobId);
    const saved = await new CandidateStore(root(input.handle), now).save(approvalId, jobId, built.candidate);
    if (!saved.ok) {
      return { status: "refused", reasons: [{ code: "candidate_store_corrupt", detail: `저장된 승인 후보 r${saved.revision}을 읽지 못했습니다. 파일은 그대로 두었고, 확인 전에는 새 후보를 만들지 않습니다` }] };
    }
    const { record, created } = saved;
    const at = now();
    // Re-entering an unchanged screen shows the approval already recorded; it never records a new one.
    let approval: ApprovalView | null = null;
    let ledgerReadable = true;
    try {
      const last = latestOf(await ledgerOf(input.handle).read(), approvalId);
      approval = last && evaluate(last, { latest: { revision: record.revision, payloadHash: record.payloadHash }, binding: profile.binding(), now: at });
    } catch { ledgerReadable = false; }
    const nonce = nonces.issue({
      handle: input.handle, approvalId, jobId, revision: record.revision, payloadHash: record.payloadHash,
      amount: record.preview.amount, principalHandle: record.preview.principal.handle,
    }, at.getTime());
    return {
      status: "prepared", approvalId, revision: record.revision, payloadHash: record.payloadHash, created, preparedAt: record.preparedAt,
      request: built.candidate.request, snapshots: built.candidate.snapshots, preview: record.preview,
      nonce: { value: nonce.value, expiresAt: new Date(nonce.expiresAt).toISOString() }, approval, ledgerReadable,
    };
  }

  type ApproveInput = {
    handle: string; approvalId: string; revision: number; payloadHash: string; nonce: string; amount: string; principalHandle: string;
    approver: { serverId: string; connectionId: string };
  };

  /**
   * Records one approval. In order: the approver ids are plain tokens; the clock is readable; the
   * nonce was issued for this revision, is unused and unexpired, and the re-typed amount and handle
   * match (the nonce is spent here); the stored latest revision still verifies and is the one
   * presented; the identity is verified and bound as in the revision; a fresh GET rebuilds the same
   * payload hash; every expiry bound is known. Only then is one event appended, unless a valid
   * approval of the same revision already exists, which is returned unchanged.
   */
  async function approve(input: ApproveInput): Promise<ApprovalApproveResult> {
    const profile = await deps.profile(input.handle);
    if (!profile) return { status: "unknown-profile" };
    const refuse = (code: ApproveRefusalCode, detail: string, nonceConsumed: boolean): ApprovalApproveResult =>
      ({ status: "refused", reasons: [{ code, detail }], nonceConsumed });
    if (!APPROVER_PART.test(input.approver.serverId) || !APPROVER_PART.test(input.approver.connectionId)) {
      return refuse("approver_invalid", "승인자 식별값(serverId·연결 식별자)은 영문·숫자·._:- 128자 이내여야 합니다", false);
    }
    const at = now();
    if (!Number.isFinite(at.getTime())) return refuse("clock_unknown", "현재 시각을 확인하지 못했습니다", false);

    const taken = nonces.take(input, at.getTime());
    if (!taken.ok) return { status: "refused", reasons: taken.reasons, nonceConsumed: false };
    const { jobId } = taken.scope;
    if (approvalIdOf(input.handle, jobId) !== input.approvalId) return refuse("nonce_mismatch", "approvalId가 확인 코드의 잡과 다릅니다", true);

    // The stored revision is read and verified again; a damaged latest revision is never approved.
    // Defensive re-check: a new preparation supersedes the nonce, so take() already refuses an older revision.
    let latest: CandidateRecord | null;
    try { latest = await new CandidateStore(root(input.handle), now).latest(jobId); }
    catch { return refuse("candidate_store_corrupt", "저장된 승인 후보를 검증하지 못했습니다. 파일은 그대로 두었습니다", true); }
    if (!latest || latest.revision !== input.revision || latest.payloadHash !== input.payloadHash) {
      return refuse("revision_stale", `최신 승인 후보는 r${latest?.revision ?? "없음"}입니다. 화면을 다시 준비해 최신 revision을 승인하세요`, true);
    }
    // Defensive re-check against the stored revision; take() already compared with the values it was issued for.
    if (input.amount !== latest.preview.amount) return refuse("amount_mismatch", "다시 입력한 금액이 승인 후보의 정규화 금액과 정확히 같지 않습니다", true);
    if (!handleMatches(input.principalHandle, latest.preview.principal.handle)) return refuse("handle_mismatch", "다시 입력한 @handle이 입찰 명의와 정확히 같지 않습니다", true);

    const binding = profile.binding();
    const principal = latest.preview.principal;
    if (binding?.status !== "verified" || binding.agentId === null) return refuse("identity_needs_check", "에이전트 명의가 verified가 아니어서 승인할 수 없습니다", true);
    if (binding.credentialBindingId !== principal.credentialBindingId || binding.agentId !== principal.agentId || binding.handle !== principal.handle) {
      return refuse("credential_changed", "키 바인딩이나 명의가 승인 후보를 만든 뒤 바뀌었습니다. 다시 준비하세요", true);
    }

    // A fresh GET and the same research must build the very same payload; any change is a new revision to prepare.
    const research = await deps.research(input.handle, latest.preview.research.claimKey);
    if (!research) return refuse("candidate_refused", "등록된 조사 결과를 다시 읽지 못했습니다", true);
    const rebuilt = buildCandidate({ research, binding, job: await readJob(profile, jobId), terms: termsOf(latest), now: at });
    if (!rebuilt.ok) {
      const unavailable = rebuilt.reasons.find((reason) => reason.code === "job_unavailable");
      if (unavailable) return refuse("job_unavailable", unavailable.detail, true);
      return { status: "refused", reasons: rebuilt.reasons.map((reason) => ({ code: "candidate_refused" as const, detail: `${reason.code}: ${reason.detail}` })), nonceConsumed: true };
    }
    if (rebuilt.candidate.payloadHash !== latest.payloadHash) return refuse("payload_changed", "공고·근거·정책 중 승인 내용이 바뀌었습니다. 다시 준비해 새 revision을 승인하세요", true);

    const expiry = expiryOf(at, latest.preview);
    if (!expiry.ok) return refuse(expiry.code, expiry.detail, true);

    const candidate: LatestCandidate = { revision: latest.revision, payloadHash: latest.payloadHash };
    const evidenceHash = (latest.content.snapshots as { evidenceSha256: string }).evidenceSha256;
    try {
      return await ledgerOf(input.handle).transact<ApprovalApproveResult>((events) => {
        // Defensive re-check: take() already spends a nonce once, and a restart forgets every nonce.
        if (events.some((event) => event.nonce === input.nonce)) return { event: null, value: refuse("nonce_used", "이미 원장에 기록된 확인 코드입니다", true) };
        const last = latestOf(events, input.approvalId);
        const current = last && evaluate(last, { latest: candidate, binding, now: at });
        if (current?.state === "approved" && last!.revision === latest.revision) return { event: null, value: { status: "approved", created: false, approval: current } };
        const event: ApprovalEvent = {
          schema: "approval-ledger-v1", kind: "approval", eventId: randomUUID(),
          approvalId: input.approvalId, revision: latest.revision, payloadHash: latest.payloadHash, evidenceHash,
          approverId: `${input.approver.serverId}/${input.approver.connectionId}`,
          approver: { serverId: input.approver.serverId, connectionId: input.approver.connectionId, verification: "client-supplied" },
          approvedAt: at.toISOString(), expiresAt: expiry.expiresAt.toISOString(), expiresBy: expiry.by,
          nonce: input.nonce, policyVersion: APPROVAL_POLICY_VERSION, jobId,
          principal: { agentId: principal.agentId, credentialBindingId: principal.credentialBindingId, bindingVerifiedAt: binding.verifiedAt },
        };
        return { event, value: { status: "approved", created: true, approval: evaluate(event, { latest: candidate, binding, now: at }) } };
      });
    } catch (error) {
      if (error instanceof LedgerCorrupt) return refuse("ledger_corrupt", ledgerCorruptDetail(input.handle, error.line), true);
      return refuse("ledger_write_failed", "승인 원장에 기록하지 못했습니다. 기존 기록은 그대로이며 승인되지 않았습니다", true);
    }
  }

  return { prepare, approve };
}
