import { compareDecimal, displayDecimal } from "../shared/decimal";
import type { ResearchState } from "../shared/research";
import type {
  CheckpointChoice, RejectionCode, ResearchResumeResult, ResearchStatusEntry, ResearchStatusOutput, ResultStatus, StateReason,
} from "../shared/research-status";
import type { StatusColor } from "./recommendation-view";
import { safeguardLabel } from "./research-view";

export type Tone = StatusColor | "foregroundMuted";
export interface Line { text: string; tone: Tone }

const usdc = (value: string) => `${displayDecimal(value)} USDC`;
const minute = (at: string) => at.slice(0, 16).replace("T", " ");

/** Shown with every result: a draft is never an approval or a submission (#69). */
export const READY_DRAFT_NOTE = "ready_draft는 제안서 초안일 뿐 승인·제출 상태가 아닙니다. 입찰은 별도 승인 단계에서만 합니다.";

const results: Record<ResultStatus, { label: string; color: StatusColor }> = {
  ready_draft: { label: "초안 준비(승인 아님)", color: "statusSuccess" },
  partial: { label: "부분 결과", color: "statusWarning" },
  hold: { label: "보류", color: "statusWarning" },
  exclude: { label: "제외", color: "statusDanger" },
  blocked: { label: "차단", color: "statusDanger" },
};
export function resultLabel(status: ResultStatus): { label: string; color: StatusColor } { return results[status]; }

const states: Record<Exclude<ResearchState, "result">, { label: string; color: StatusColor }> = {
  starting: { label: "조사 시작 중", color: "statusWarning" },
  running: { label: "조사 중", color: "statusSuccess" },
  checkpoint: { label: "조사 중 · 중간 판단 기록됨", color: "statusSuccess" },
  interrupted: { label: "중단됨 · 자동 재시작 없음", color: "statusWarning" },
  failed: { label: "실패 · 자동 재시작 없음", color: "statusDanger" },
};

const reasons: Record<StateReason, string> = {
  start_failed: "실행기 시작 실패",
  start_unconfirmed: "시작 확인 전에 끊김(데몬 재시작 또는 충돌)",
  time_limit_reached: "120분 한도 도달, 결과 없음",
};
export function reasonLabel(reason: StateReason): string { return reasons[reason]; }

/** The state badge of one research, as the candidate row and the panel show it. */
export function stateBadge(entry: Pick<ResearchStatusEntry, "state" | "result" | "reason">): { label: string; color: StatusColor } {
  if (entry.state === "result" && entry.result) return { label: `결과: ${resultLabel(entry.result.status).label}`, color: resultLabel(entry.result.status).color };
  const base = states[entry.state === "result" ? "running" : entry.state];
  return entry.reason ? { label: `${base.label} (${reasonLabel(entry.reason)})`, color: base.color } : base;
}

const choices: Record<CheckpointChoice, { label: string; color: StatusColor }> = {
  continue: { label: "계속", color: "statusSuccess" },
  narrow: { label: "범위 축소", color: "statusWarning" },
  stop: { label: "중단", color: "statusDanger" },
  hold: { label: "보류", color: "statusWarning" },
};
export function choiceLabel(choice: CheckpointChoice): { label: string; color: StatusColor } { return choices[choice]; }

const feasible = (value: boolean | null) => value === null ? "미확인" : value ? "가능" : "불가";
const sources: Record<string, string> = { router: "판정 라우터", direct: "직접 판단", manual: "운영자 입력" };

/** The 60-minute judgment with its basis, or when it is due or overdue; the 120-minute limit is stated as not extendable. */
export function checkpointLines(entry: Pick<ResearchStatusEntry, "checkpoint" | "checkpointDueAt" | "deadlineAt" | "state">, now: Date): Line[] {
  const lines: Line[] = [];
  const checkpoint = entry.checkpoint;
  if (checkpoint) {
    const choice = choiceLabel(checkpoint.choice);
    lines.push({ text: `60분 중간 판단: ${choice.label} (경과 ${checkpoint.elapsedMinutes}분 · ${minute(checkpoint.at)})`, tone: choice.color });
    lines.push({ text: `근거: ${checkpoint.reason}`, tone: "foregroundMuted" });
    const basis = checkpoint.basis;
    lines.push({ text: `입증 후보 ${basis.provenCandidates}건 · 필수 발견 ${basis.requiredFindings === null ? "미정" : `${basis.requiredFindings}건`} · 남은 비용 ${usdc(basis.remainingUSDC)} · 남은 시간 ${basis.remainingMinutes}분 · 형식 충족 ${feasible(basis.formatFeasible)}`, tone: "foregroundMuted" });
    if (basis.differences.length > 0) lines.push({ text: `독립 기대값과 실제 차이: ${basis.differences.join("; ")}`, tone: "foregroundMuted" });
    if (basis.rejected.length > 0) lines.push({ text: `탈락: ${basis.rejected.join("; ")}`, tone: "foregroundMuted" });
    if (checkpoint.routerRecord) {
      const record = checkpoint.routerRecord;
      lines.push({ text: `판정 출처 ${sources[record.source] ?? record.source} · 신뢰도 ${record.confidence === null ? "없음" : record.confidence.toFixed(2)}${record.reason ? ` · ${record.reason}` : ""}`, tone: "foregroundMuted" });
    }
  } else if (entry.checkpointDueAt === null) {
    lines.push({ text: "60분 중간 판단: 이전 시도에서 이미 지난 시점", tone: "foregroundMuted" });
  } else if (now.getTime() >= Date.parse(entry.checkpointDueAt) && (entry.state === "running" || entry.state === "starting")) {
    lines.push({ text: `60분 중간 판단 기한 지남(${minute(entry.checkpointDueAt)}): 판단 기록 없음`, tone: "statusWarning" });
  } else if (entry.state !== "result") {
    lines.push({ text: `60분 중간 판단 예정 ${minute(entry.checkpointDueAt)}`, tone: "foregroundMuted" });
  }
  lines.push({ text: `시간 한도 120분(연장 없음) · 이번 시도 종료 ${minute(entry.deadlineAt)}`, tone: "foregroundMuted" });
  return lines;
}

/** The cumulative cost over all attempts, and each attempt's share; an unmetered share is marked as a conservative bound. */
export function costLines(entry: Pick<ResearchStatusEntry, "cost" | "attempts">): Line[] {
  const { cost } = entry;
  const lines: Line[] = [{
    text: `누적 비용 ${usdc(cost.incurredUSDC)}${cost.estimated ? "(보수적 상한 포함)" : ""} · 예약 ${usdc(cost.reservedUSDC)} · 남은 비용 ${usdc(cost.remainingUSDC)} · 상한 ${usdc(cost.capUSDC)}`,
    tone: cost.estimated ? "statusWarning" : "foregroundMuted",
  }];
  if (entry.attempts.length > 1) {
    for (const attempt of entry.attempts) {
      const state = stateBadge({ state: attempt.state, result: null, reason: null }).label;
      lines.push({ text: `시도 ${attempt.number} · ${attempt.attemptId.slice(0, 8)} · ${state} · ${usdc(attempt.incurredUSDC)}${attempt.estimated ? " 추정" : ""}${attempt.minutesUsed === null ? "" : ` · ${attempt.minutesUsed}분`}`, tone: "foregroundMuted" });
    }
  }
  return lines;
}

const evidenceTones = { verified: "statusSuccess", unverified: "statusWarning", refuted: "statusDanger" } as const;
const evidenceLabels = { verified: "입증", unverified: "미검증", refuted: "반증" } as const;

/** Evidence, checked-and-fine items, rejected hypotheses, unknowns and the next evidence of a registered result. */
export function resultLines(result: NonNullable<ResearchStatusEntry["result"]>): Line[] {
  const lines: Line[] = [{ text: `결과 hash ${result.resultHash.slice(0, 12)} · 등록 ${minute(result.registeredAt)}${result.commit ? ` · commit ${result.commit.slice(0, 7)}` : ""}`, tone: "foregroundMuted" }];
  for (const item of result.evidence) {
    const where = [item.path && `${item.path}${item.lineRange ? `:${item.lineRange}` : ""}`, item.commit && `@${item.commit.slice(0, 7)}`].filter(Boolean).join(" ");
    lines.push({ text: `[${evidenceLabels[item.result]}] ${item.claim}${where ? ` — ${where}` : ""}`, tone: evidenceTones[item.result] });
  }
  if (result.evidence.length === 0) lines.push({ text: "증거 없음", tone: "statusWarning" });
  if (result.checkedAndFine.length > 0) lines.push({ text: `확인 후 이상 없음: ${result.checkedAndFine.join("; ")}`, tone: "foregroundMuted" });
  if (result.rejectedHypotheses.length > 0) lines.push({ text: `기각한 가설: ${result.rejectedHypotheses.join("; ")}`, tone: "foregroundMuted" });
  lines.push(result.unknowns.length > 0
    ? { text: `미확인 항목: ${result.unknowns.join("; ")}`, tone: "statusWarning" }
    : { text: "미확인 항목 없음", tone: "foregroundMuted" });
  if (result.nextEvidence.length > 0) lines.push({ text: `다음 필요한 근거: ${result.nextEvidence.join("; ")}`, tone: "foregroundMuted" });
  if (result.netLow !== null || result.netBase !== null || result.netHigh !== null) {
    const net = (value: string | null) => value === null ? "미정" : usdc(value);
    lines.push({ text: `실수령 low ${net(result.netLow)} · base ${net(result.netBase)} · high ${net(result.netHigh)}`, tone: "foregroundMuted" });
  }
  if (result.proposalDraft) {
    const failed = result.proposalDraft.checks.filter((check) => !check.ok);
    lines.push({ text: `제안서 초안 ${result.proposalDraft.text.length}자 · 형식 검사 ${result.proposalDraft.checks.length - failed.length}/${result.proposalDraft.checks.length} 통과`, tone: failed.length > 0 ? "statusWarning" : "foregroundMuted" });
  }
  lines.push({ text: READY_DRAFT_NOTE, tone: "foregroundMuted" });
  return lines;
}

const rejections: Record<RejectionCode, string> = {
  unreadable: "읽기 실패",
  not_regular_file: "일반 파일 아님",
  too_large: "크기 초과",
  invalid_json: "JSON 아님",
  schema_violation: "schema 위반",
  request_mismatch: "requestId 불일치",
  attempt_mismatch: "attemptId 불일치",
  stale_previous_attempt: "이전 시도 파일",
  input_hash_mismatch: "inputHash 불일치",
  hash_mismatch: "hash 불일치",
};
export function rejectionLabel(code: RejectionCode): string { return rejections[code]; }

/** Every line of one research, in display order. */
export function statusLines(entry: ResearchStatusEntry, now: Date): Line[] {
  const lines: Line[] = [{ text: `시도 ${entry.attemptNumber} · attempt ${entry.attemptId.slice(0, 8)} · 시작 ${minute(entry.startedAt)} · bundle ${entry.bundleHash.slice(0, 12)}`, tone: "foregroundMuted" }];
  lines.push(...checkpointLines(entry, now));
  lines.push(...costLines(entry));
  if (entry.rejection?.code === "stale_previous_attempt") {
    // A file an earlier attempt left is expected until the new attempt writes its own; it is not a fault.
    lines.push({ text: `${entry.rejection.detail} (${entry.rejection.file})`, tone: "foregroundMuted" });
  } else if (entry.rejection) {
    lines.push({ text: `결과 등록 거절: ${rejectionLabel(entry.rejection.code)} — ${entry.rejection.detail} (${entry.rejection.file}, ${minute(entry.rejection.at)})`, tone: "statusDanger" });
  }
  if (entry.result) lines.push(...resultLines(entry.result));
  if (entry.canResume) lines.push({ text: "다시 시작하려면 '조사 재개'를 누르세요. 새 attemptId로 시작하고 비용은 누적됩니다.", tone: "foregroundMuted" });
  else if (entry.state === "interrupted" || entry.state === "failed") {
    const limit = compareDecimal(entry.cost.remainingUSDC, "0") <= 0 ? "비용" : "시간";
    lines.push({ text: `상한 소진, 재개 불가 (${limit} 한도, 연장 없음)`, tone: "statusDanger" });
  }
  return lines;
}

/** The research of a job a candidate row shows: the most recently updated one, if any. */
export function entryForJob(output: ResearchStatusOutput | undefined, jobId: string): ResearchStatusEntry | null {
  if (!output || output.status !== "ok") return null;
  return output.entries.find((entry) => entry.jobId === jobId) ?? null;
}

/** What the screen says after a resume request. */
export function resumeMessage(result: ResearchResumeResult): { text: string; color: StatusColor } {
  switch (result.status) {
    case "unknown-profile": return { text: "프로필을 찾지 못했습니다.", color: "statusDanger" };
    case "not_found": return { text: "조사 기록을 찾지 못했습니다.", color: "statusDanger" };
    case "not_resumable": return { text: `재개할 수 없는 상태입니다: ${stateBadge(result.entry).label}`, color: "statusWarning" };
    case "registered": return { text: "이전 시도의 결과를 검증해 등록했습니다. 새로 시작하지 않았습니다.", color: "statusSuccess" };
    case "limit_reached": return result.limit === "time"
      ? { text: "120분 시간 한도를 다 써서 재개하지 않습니다(연장 없음).", color: "statusDanger" }
      : { text: "조사비 상한을 다 써서 재개하지 않습니다.", color: "statusDanger" };
    case "blocked_capability": return { text: `조사 에이전트 만들지 않음 (blocked_capability): 부족한 보호 장치 ${result.missing.map(safeguardLabel).join(", ")}`, color: "statusDanger" };
    case "resumed": return { text: `시도 ${result.entry.attemptNumber}로 재개했습니다 · attempt ${result.entry.attemptId.slice(0, 8)}`, color: "statusSuccess" };
    case "existing": return { text: "다른 요청이 이미 재개했습니다. 추가 비용은 없습니다.", color: "statusWarning" };
  }
}
