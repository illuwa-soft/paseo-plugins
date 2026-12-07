import type { ApprovalPrepareResult, ApprovalTerms } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import { ZodError } from "zod";
import { MarketError, TokenInvalid, VaultLocked } from "../market-client";
import { buildCandidate, type JobRead, type RegisteredResearch } from "./candidate";
import { sha256Text } from "./payload";
import { approvalIdOf, approvalRoot, CandidateStore } from "./store";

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
}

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
 * Approval preparation (#76). It reads one job with GET, the identity binding and a registered
 * research result, and writes an immutable approved-bid-v1 candidate revision. It records no
 * approval, issues no nonce and never calls a market write API.
 */
export function approvalService(deps: ApprovalDeps) {
  const root = deps.root ?? approvalRoot;
  const now = deps.now ?? (() => new Date());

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
    return {
      status: "prepared", approvalId, revision: record.revision, payloadHash: record.payloadHash, created, preparedAt: record.preparedAt,
      request: built.candidate.request, snapshots: built.candidate.snapshots, preview: record.preview,
    };
  }

  return { prepare };
}
