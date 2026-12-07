import type { ApprovalTerms, Refusal } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import { buildCandidate, type Candidate, type RegisteredResearch } from "./candidate";
import { sha256Text } from "./payload";
import { inputsStaleReasons, type CurrentInputs, type InputsStaleCode } from "./current";
import type { CandidateRecord } from "./store";

/** The job GET a recheck reads; the only market call it makes. */
export interface JobReader { job(id: string): Promise<{ job: Record<string, unknown>; raw: string }> }

/** Why a stored revision no longer rebuilds to the same payload. */
export type RecheckCode = "identity_needs_check" | "credential_changed" | "candidate_refused" | "job_unavailable" | "payload_changed" | InputsStaleCode;
export interface RecheckRefusal { code: RecheckCode; detail: string }

export type Recheck<M> =
  | {
    ok: true; binding: BindingRecord & { status: "verified"; agentId: string }; research: RegisteredResearch; market: M; candidate: Candidate;
    /** The fresh job GET the candidate was rebuilt from. */
    job: Record<string, unknown>;
    /** The current inputs the revision was checked against; null when none were given. */
    current: CurrentInputs | null;
  }
  | { ok: false; reasons: RecheckRefusal[] };

export interface RecheckInput<M extends JobReader> {
  record: CandidateRecord;
  binding: BindingRecord | null;
  /** Reads the registered research result again; null when it is gone. */
  research(): Promise<RegisteredResearch | null>;
  /** Makes the market client the job is read with; a failure (vault, key) is job_unavailable. */
  market(): Promise<M>;
  /**
   * Whether that client uses the key the identity was verified with (#78). Left out, the key is not
   * compared; a submission always passes it, so it never reads or posts with another key.
   */
  sameCredential?(market: M): boolean;
  /** Why the job could not be read, as a constant text. */
  failure(error: unknown): string;
  /**
   * The current operator inputs and rate settings. Given, a revision whose research ran on other
   * inputs, settings or Myself commitments is stale (PR #80, S1).
   */
  current?(): Promise<CurrentInputs>;
  at: Date;
}

/** The terms a stored revision was prepared with, to build it again from fresh reads. */
export function termsOf(record: CandidateRecord): ApprovalTerms {
  const bid = record.content.bid as { amount: string; slaSeconds: number; verifiableOffered: boolean; validUntil: { state: string; value?: unknown } };
  return {
    amount: bid.amount, slaSeconds: bid.slaSeconds, verifiableOffered: bid.verifiableOffered,
    ...(bid.validUntil.state === "value" ? { validUntil: String(bid.validUntil.value) } : {}),
  };
}

const refuse = (code: RecheckCode, detail: string): { ok: false; reasons: RecheckRefusal[] } => ({ ok: false, reasons: [{ code, detail }] });

/**
 * Checks a stored revision against the present (#77, reused by #78). In order: the identity is
 * verified and bound as in the revision; the research result still reads back; the market client
 * still matches the current operator inputs, rate settings and Myself commitments, when given (PR #80,
 * S1); the market client uses the verified key; a fresh job GET and that research rebuild the very
 * same payload hash. Any change is a refusal: the revision has to be prepared and approved again.
 */
export async function recheckRevision<M extends JobReader>(input: RecheckInput<M>): Promise<Recheck<M>> {
  const { binding, record } = input;
  const principal = record.preview.principal;
  if (binding?.status !== "verified" || binding.agentId === null) return refuse("identity_needs_check", "에이전트 명의가 verified가 아닙니다");
  if (binding.credentialBindingId !== principal.credentialBindingId || binding.agentId !== principal.agentId || binding.handle !== principal.handle) {
    return refuse("credential_changed", "키 바인딩이나 명의가 승인 후보를 만든 뒤 바뀌었습니다. 다시 준비하세요");
  }
  const verified = binding as BindingRecord & { status: "verified"; agentId: string };

  const research = await input.research();
  if (!research) return refuse("candidate_refused", "등록된 조사 결과를 다시 읽지 못했습니다");
  // Read from plugin-data and settings only, so a stale revision makes no market call at all.
  const current = input.current ? await input.current() : null;
  if (current) {
    const stale = inputsStaleReasons(research.bundle, current);
    if (stale.length > 0) return { ok: false, reasons: stale };
  }

  let market: M;
  let job: Awaited<ReturnType<JobReader["job"]>>;
  try { market = await input.market(); }
  catch (error) { return refuse("job_unavailable", input.failure(error)); }
  if (input.sameCredential && !input.sameCredential(market)) {
    return refuse("credential_changed", "잡 조회에 쓸 키가 명의를 확인한 키와 다릅니다. 명의 재확인 뒤 다시 승인하세요");
  }
  try { job = await market.job(record.preview.jobId); }
  catch (error) { return refuse("job_unavailable", input.failure(error)); }

  const rebuilt = buildCandidate({ research, binding: verified, job: { ok: true, job: job.job, rawSha256: sha256Text(job.raw) }, terms: termsOf(record), now: input.at });
  if (!rebuilt.ok) {
    const unavailable = rebuilt.reasons.find((reason) => reason.code === "job_unavailable");
    if (unavailable) return refuse("job_unavailable", unavailable.detail);
    return { ok: false, reasons: rebuilt.reasons.map((reason: Refusal) => ({ code: "candidate_refused" as const, detail: `${reason.code}: ${reason.detail}` })) };
  }
  if (rebuilt.candidate.payloadHash !== record.payloadHash) {
    return refuse("payload_changed", "공고·근거·정책 중 승인 내용이 바뀌었습니다. 다시 준비해 새 revision을 승인하세요");
  }
  return { ok: true, binding: verified, research, market, candidate: rebuilt.candidate, job: job.job, current };
}
