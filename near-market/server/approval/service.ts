import type { ApprovalPrepareResult, ApprovalTerms } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import { MarketError, VaultLocked } from "../market-client";
import { buildCandidate, type JobRead, type RegisteredResearch } from "./candidate";
import { approvalIdOf, approvalRoot, CandidateStore } from "./store";

/** The job GET the preparation reads; it is the only market call this service can make. */
export interface JobReader { job(id: string): Promise<Record<string, unknown>> }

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
}

/** Why the job could not be read, without anything taken from the key or the response body. */
function jobFailure(error: unknown): string {
  if (error instanceof VaultLocked) return "Bitwarden 보관함이 잠겨 잡을 조회하지 못했습니다";
  if (error instanceof MarketError) return `잡 조회 HTTP ${error.status}`;
  return "잡 조회 실패(네트워크 또는 응답 형식)";
}

/**
 * Approval preparation (#76). It reads one job with GET, the identity binding and a registered
 * research result, and writes an immutable approved-bid-v1 candidate revision. It records no
 * approval, issues no nonce and never calls a market write API.
 */
export function approvalService(deps: ApprovalDeps) {
  const root = deps.root ?? approvalRoot;
  const now = deps.now ?? (() => new Date());

  async function readJob(profile: ApprovalProfile, jobId: string): Promise<JobRead> {
    try { return { ok: true, job: await (await profile.market()).job(jobId) }; }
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
    const { record, created } = await new CandidateStore(root(input.handle), now).save(approvalId, jobId, built.candidate);
    return {
      status: "prepared", approvalId, revision: record.revision, payloadHash: record.payloadHash, created, preparedAt: record.preparedAt,
      request: built.candidate.request, snapshots: built.candidate.snapshots, preview: record.preview,
    };
  }

  return { prepare };
}
