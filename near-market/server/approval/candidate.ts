import { APPROVAL_POLICY, isQuoteJob, type ApprovalPreview, type ApprovalTerms, type Refusal } from "../../shared/approval";
import { amountErrorText, checkAmount, compareDecimal, multiplyDecimal, subtractDecimal } from "../../shared/decimal";
import { RECOMMENDATION_POLICY } from "../../shared/recommendation";
import type { ResearchResult } from "../../shared/research-status";
import type { BindingRecord } from "../binding";
import { canonical, sha256 } from "../recommend/canonical";
import type { StoredBundle } from "../research/bundle";
import { resultHashOf } from "../research/result";
import { bidPath, canonicalV1, omitted, payloadHashOf, sha256Text, valued, wireBody, type OptionalField } from "./payload";

/** A registered research-result-v1 (#75) and the bundle it ran on; the only source of research hashes. */
export interface RegisteredResearch {
  claimKey: string;
  attemptId: string;
  result: ResearchResult;
  bundle: StoredBundle;
}

/** The latest job GET: the JobView as the market returned it and the SHA-256 of its raw body, or why it could not be read. */
export type JobRead = { ok: true; job: Record<string, unknown>; rawSha256: string } | { ok: false; detail: string };

export interface CandidateSource {
  research: RegisteredResearch;
  binding: BindingRecord | null;
  job: JobRead;
  terms: ApprovalTerms;
  now: Date;
}

/** A candidate that passed every check: its fixed content, the exact wire body and what the screen shows. */
export interface Candidate {
  content: Record<string, unknown>;
  payloadHash: string;
  wireBody: string;
  /** SHA-256 of the raw job GET body. Kept beside the candidate, outside the payload hash. */
  jobRawSha256: string;
  request: { method: "POST"; path: string; bodySha256: string };
  snapshots: { displaySha256: string; evidenceSha256: string };
  preview: ApprovalPreview;
}

export type Built = { ok: true; candidate: Candidate } | { ok: false; reasons: Refusal[] };

const text = (job: Record<string, unknown>, key: string): string | null => typeof job[key] === "string" ? job[key] as string : null;
const flag = (job: Record<string, unknown>, key: string): boolean | null => typeof job[key] === "boolean" ? job[key] as boolean : null;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** The SLA range of a job kind; quotes allow a shorter SLA than standard bids. */
export function slaRange(quote: boolean): { min: number; max: number } {
  return quote ? APPROVAL_POLICY.quoteSla : APPROVAL_POLICY.standardSla;
}

/** Checks the requested principal against the verified binding: only the key's own agent, never asSelf or a handle. */
function principalRefusals(terms: ApprovalTerms, verifiedAgentId: string | null): Refusal[] {
  const reasons: Refusal[] = [];
  if (terms.asSelf === true) reasons.push({ code: "principal_not_self", detail: "asSelf=true: 사람 명의(Myself) 입찰은 이 경로에서 만들지 않습니다" });
  if (terms.handle !== undefined) reasons.push({ code: "principal_not_self", detail: "handle 필드: 세션 asSelf 최초 입찰용이라 에이전트 키 경로에서 보내지 않습니다" });
  if (terms.agentId !== undefined && terms.agentId !== verifiedAgentId) {
    reasons.push({ code: "principal_not_self", detail: `요청 agentId ${terms.agentId}가 확인된 명의${verifiedAgentId ? ` ${verifiedAgentId}` : ""}와 다릅니다` });
  }
  return reasons;
}

/** The quote-only validUntil: absolute UTC, after now, and at most 14 days ahead. */
function validUntilOf(terms: ApprovalTerms, quote: boolean, now: Date): { field: OptionalField<string> } | { refusal: Refusal } {
  const given = terms.validUntil ?? null;
  if (!quote) {
    return given === null ? { field: omitted } : { refusal: { code: "quote_fields_on_non_quote", detail: `quote가 아닌 잡에 validUntil ${given}` } };
  }
  if (given === null) return { refusal: { code: "quote_valid_until_missing", detail: "quote 잡은 절대 UTC validUntil이 필요합니다" } };
  const at = Date.parse(given);
  if (!UTC.test(given) || Number.isNaN(at)) return { refusal: { code: "quote_valid_until_invalid", detail: `UTC 시각(…Z)이 아닙니다: ${given}` } };
  if (at <= now.getTime()) return { refusal: { code: "quote_valid_until_invalid", detail: `이미 지난 시각입니다: ${given}` } };
  if (at - now.getTime() > APPROVAL_POLICY.quoteValidMaxMs) return { refusal: { code: "quote_valid_until_invalid", detail: `14일보다 먼 시각입니다: ${given}` } };
  return { field: valued(given) };
}

/**
 * Builds the approved-bid-v1 candidate (#68) or lists every reason it cannot be built. A pure
 * function of its source: the same research, identity, job and terms always give the same payload
 * hash, and no read time enters the hash.
 */
export function buildCandidate(source: CandidateSource): Built {
  const { research, binding, terms, now } = source;
  const { result, bundle } = research;
  const reasons: Refusal[] = [];

  // The registered copy is checked once more right before it is bound: its own hash, and that it ran on this bundle.
  if (resultHashOf(result as unknown as Record<string, unknown>) !== result.resultHash) {
    return { ok: false, reasons: [{ code: "research_mismatch", detail: "조사 결과 내용이 resultHash와 맞지 않습니다" }] };
  }
  if (result.inputHash !== bundle.bundleHash) {
    return { ok: false, reasons: [{ code: "research_mismatch", detail: `조사 결과 inputHash가 조사 번들 ${bundle.bundleHash.slice(0, 12)}와 다릅니다` }] };
  }

  const proposal = result.status === "ready_draft" ? result.proposalDraft?.text ?? null : null;
  if (proposal === null) reasons.push({ code: "research_not_ready", detail: `조사 결과 ${result.status}${result.proposalDraft ? "" : ", 제안서 초안 없음"}: ready_draft 초안만 승인 준비할 수 있습니다` });

  const verified = binding?.status === "verified" && binding.agentId !== null && binding.handle !== null ? binding : null;
  if (!verified) reasons.push({ code: "identity_needs_check", detail: binding ? `명의 확인 필요${binding.reason ? ` (${binding.reason})` : ""}` : "데몬 시작 뒤 첫 명의 확인 전입니다(대시보드 새로고침 후 다시 시도)" });
  reasons.push(...principalRefusals(terms, verified?.agentId ?? null));

  const job = source.job.ok ? source.job.job : null;
  const jobRawSha256 = source.job.ok ? source.job.rawSha256 : null;
  if (!source.job.ok) reasons.push({ code: "job_unavailable", detail: source.job.detail });
  else if (job && job.jobId !== bundle.job.jobId) reasons.push({ code: "job_mismatch", detail: `잡 조회 결과 ${String(job.jobId)}가 조사 대상 ${bundle.job.jobId}와 다릅니다` });

  if (job) {
    const token = text(job, "budgetToken");
    if (token !== APPROVAL_POLICY.currency) reasons.push({ code: "not_usdc", detail: `공고 통화 ${token ?? "없음"}: USDC 공고만 입찰합니다` });
  }

  const inputsAmount = bundle.economics.amount;
  const checked = checkAmount(terms.amount ?? inputsAmount);
  let amount: string | null = null;
  if (!checked.ok) reasons.push({ code: "amount_invalid", detail: `${terms.amount ?? inputsAmount}: ${amountErrorText(checked.error)}` });
  else if (inputsAmount === "" || compareDecimal(checked.value, inputsAmount) !== 0) {
    reasons.push({ code: "amount_not_inputs", detail: `제안 금액 ${checked.value}가 조사 당시 제안 예정액(A) ${inputsAmount || "없음"}(출처 ${bundle.economics.amountSource ?? "없음"})와 다릅니다. 다른 금액은 운영 입력 수정 뒤 새 조사가 필요합니다` });
  } else amount = checked.value;

  const quote = job ? isQuoteJob(job) : false;
  let validUntil: OptionalField<string> | null = null;
  if (job) {
    const range = slaRange(quote);
    if (!Number.isSafeInteger(terms.slaSeconds) || terms.slaSeconds < range.min || terms.slaSeconds > range.max) {
      reasons.push({ code: "sla_out_of_range", detail: `slaSeconds ${terms.slaSeconds}: ${quote ? "quote" : "일반"} 입찰은 ${range.min}..${range.max}초 정수` });
    }
    const until = validUntilOf(terms, quote, now);
    if ("refusal" in until) reasons.push(until.refusal); else validUntil = until.field;
  }

  if (reasons.length > 0 || !verified || !job || jobRawSha256 === null || amount === null || proposal === null || validUntil === null) return { ok: false, reasons };

  const agentId = verified.agentId!;
  const handle = verified.handle!;
  const body = wireBody({ amount, proposal, slaSeconds: terms.slaSeconds, verifiableOffered: terms.verifiableOffered, validUntil, agentId });
  const request = { method: "POST" as const, path: bidPath(bundle.job.jobId), bodySha256: sha256Text(body) };
  const payout = multiplyDecimal(amount, RECOMMENDATION_POLICY.feeMultiplier);
  const economics = bundle.economics;
  const myselfConfirmedAt = bundle.capacity.myself?.confirmedAt ?? null;

  const preview: ApprovalPreview = {
    jobId: bundle.job.jobId,
    title: text(job, "title"), description: text(job, "description"),
    jobKind: text(job, "jobKind"), jobStatus: text(job, "status"), quote,
    budgetAmount: text(job, "budgetAmount"), budgetToken: text(job, "budgetToken"),
    requiresVerifiable: flag(job, "requiresVerifiable"), minBuilderVerification: text(job, "minBuilderVerification"),
    entriesCloseAt: text(job, "entriesCloseAt"), quoteDeadlineAt: text(job, "quoteDeadlineAt"),
    principal: { agentId, handle, credentialBindingId: verified.credentialBindingId },
    amount, inputsAmount, fee: subtractDecimal(amount, payout), payout,
    costLow: economics.costLow, costBase: economics.costBase, costHigh: economics.costHigh,
    netLow: economics.netLow, netBase: economics.netBase, netHigh: economics.netHigh,
    slaSeconds: terms.slaSeconds, verifiableOffered: terms.verifiableOffered, validUntil,
    proposal,
    research: { claimKey: research.claimKey, attemptId: research.attemptId, resultHash: result.resultHash, commit: result.commit, evidenceCount: result.evidence.length, unknowns: result.unknowns },
    costTableVersion: economics.settings.costTableVersion,
    myselfConfirmedAt,
  };

  const researchFixed = {
    claimKey: research.claimKey, attemptId: research.attemptId, inputHash: result.inputHash, resultHash: result.resultHash,
    commit: result.commit, evidenceHash: sha256(canonical(result.evidence)),
  };
  const recommendation = bundle.recommendation;
  const recommendationFixed = {
    runId: recommendation.runId, runContentHash: recommendation.runContentHash, policyVersion: recommendation.policyVersion,
    gateTableVersion: recommendation.gateTableVersion, costTableVersion: recommendation.costTableVersion,
    outcome: recommendation.candidate?.outcome ?? null, lane: recommendation.candidate?.lane ?? null,
    sha256: sha256(canonical(recommendation)),
  };
  const economicsFixed = {
    amountA: economics.amount, amountSource: economics.amountSource,
    costLow: economics.costLow, costBase: economics.costBase, costHigh: economics.costHigh,
    netLow: economics.netLow, netBase: economics.netBase, netHigh: economics.netHigh,
    feeMultiplier: RECOMMENDATION_POLICY.feeMultiplier,
    costTableVersion: economics.settings.costTableVersion, settingsSha256: economics.settings.sha256, inputsRevision: economics.inputsRevision ?? null,
    sha256: sha256(canonical(economics)),
  };
  const evidence = { bundleHash: bundle.bundleHash, criteriaHash: bundle.criteria.criteriaHash, research: researchFixed, recommendation: recommendationFixed, economics: economicsFixed };
  const snapshots = { displaySha256: sha256Text(canonicalV1(preview)), evidenceSha256: sha256Text(canonicalV1(evidence)) };

  const content = {
    policy: {
      version: APPROVAL_POLICY.version, currency: APPROVAL_POLICY.currency, feeRate: APPROVAL_POLICY.feeRate,
      standardSla: APPROVAL_POLICY.standardSla, quoteSla: APPROVAL_POLICY.quoteSla,
    },
    job: {
      // Only the fields a bid depends on are bound. Volatile fields such as updatedAt or currentMaxSlots
      // stay out, so a re-read that changes nothing that matters gives the same payload hash (#68).
      jobId: bundle.job.jobId, boardSnapshotSha256: bundle.job.sha256,
      titleSha256: preview.title === null ? null : sha256Text(preview.title),
      descriptionSha256: preview.description === null ? null : sha256Text(preview.description),
      jobKind: preview.jobKind, status: preview.jobStatus, quote, budgetToken: preview.budgetToken, budgetAmount: preview.budgetAmount,
      requiresVerifiable: preview.requiresVerifiable, minBuilderVerification: preview.minBuilderVerification,
      entriesCloseAt: preview.entriesCloseAt, quoteDeadlineAt: preview.quoteDeadlineAt,
    },
    research: researchFixed,
    recommendation: recommendationFixed,
    economics: economicsFixed,
    principal: { agentId, handle, credentialBindingId: verified.credentialBindingId },
    bid: {
      amount, proposal, slaSeconds: terms.slaSeconds, verifiableOffered: terms.verifiableOffered, validUntil,
      agentId: valued(agentId), asSelf: omitted, handle: omitted,
    },
    myselfConfirmedAt,
    request,
    snapshots,
  };
  return { ok: true, candidate: { content, payloadHash: payloadHashOf(content), wireBody: body, jobRawSha256, request, snapshots, preview } };
}
