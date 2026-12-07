import { describe, expect, it } from "vitest";
import type { ResearchStatusEntry } from "../shared/research-status";
import { checkpointLines, costLines, entryForJob, READY_DRAFT_NOTE, resultLines, resumeMessage, stateBadge, statusLines } from "./research-status-view";

function entry(patch: Partial<ResearchStatusEntry> = {}): ResearchStatusEntry {
  return {
    claimKey: "c".repeat(64), jobId: "job-1", bundleHash: "b".repeat(64), state: "running", reason: null,
    attemptId: "a".repeat(32), attemptNumber: 1, agentId: "agent-1", startedAt: "2026-12-07T01:00:00.000Z",
    checkpointDueAt: "2026-12-07T02:00:00.000Z", deadlineAt: "2026-12-07T03:00:00.000Z", checkpoint: null,
    cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "3", remainingUSDC: "0", estimated: false },
    attempts: [{ attemptId: "a".repeat(32), number: 1, state: "running", agentId: "agent-1", startedAt: "2026-12-07T01:00:00.000Z", reservedUSDC: "3", incurredUSDC: "0", estimated: false, minutesUsed: null }],
    result: null, rejection: null, canResume: false,
    ...patch,
  };
}

const result: NonNullable<ResearchStatusEntry["result"]> = {
  status: "ready_draft", resultHash: "d".repeat(64), registeredAt: "2026-12-07T02:30:00.000Z", commit: "e".repeat(40),
  evidence: [
    { claim: "열 선택 차이", source: "repo", commit: "e".repeat(40), path: "src/a.ts", lineRange: "1-2", quote: null, command: null, exit: null, expectedIndependent: 0, actual: 1, control: null, mutation: null, result: "verified", artifactHash: null },
    { claim: "두 번째 경로", source: null, commit: null, path: null, lineRange: null, quote: null, command: null, exit: null, expectedIndependent: null, actual: null, control: null, mutation: null, result: "unverified", artifactHash: null },
  ],
  checkedAndFine: ["파서"], rejectedHypotheses: ["캐시"], unknowns: ["나머지 1건"], nextEvidence: ["실제 출력"],
  proposalDraft: { text: "초안", checks: [{ rule: "길이", ok: true, detail: null }, { rule: "링크", ok: false, detail: "없음" }] },
  netLow: "-1.5", netBase: null, netHigh: "27.5",
};

describe("state mapping", () => {
  it("labels every state and says interrupted and failed research never restart by themselves", () => {
    expect(stateBadge(entry())).toEqual({ label: "조사 중", color: "statusSuccess" });
    expect(stateBadge(entry({ state: "starting" })).color).toBe("statusWarning");
    expect(stateBadge(entry({ state: "checkpoint" })).label).toContain("중간 판단");
    expect(stateBadge(entry({ state: "interrupted", reason: "time_limit_reached" }))).toEqual({ label: "중단됨 · 자동 재시작 없음 (120분 한도 도달, 결과 없음)", color: "statusWarning" });
    expect(stateBadge(entry({ state: "interrupted", reason: "start_unconfirmed" })).label).toContain("데몬 재시작");
    expect(stateBadge(entry({ state: "failed", reason: "start_failed" }))).toEqual({ label: "실패 · 자동 재시작 없음 (실행기 시작 실패)", color: "statusDanger" });
    expect(stateBadge(entry({ state: "result", result }))).toEqual({ label: "결과: 초안 준비(승인 아님)", color: "statusSuccess" });
    expect(stateBadge(entry({ state: "result", result: { ...result, status: "exclude" } })).color).toBe("statusDanger");
  });

  it("picks the job's research from the status output", () => {
    const one = entry();
    expect(entryForJob({ status: "ok", policy: { wallClockMinutes: 120, checkpointMinutes: 60, extendable: false, maxResultBytes: 1 }, entries: [one] }, "job-1")).toBe(one);
    expect(entryForJob({ status: "ok", policy: { wallClockMinutes: 120, checkpointMinutes: 60, extendable: false, maxResultBytes: 1 }, entries: [one] }, "job-2")).toBeNull();
    expect(entryForJob({ status: "unknown-profile" }, "job-1")).toBeNull();
    expect(entryForJob(undefined, "job-1")).toBeNull();
  });
});

describe("checkpoint wording", () => {
  it("shows the judgment with its basis and the router record, and the 120-minute limit as not extendable", () => {
    const lines = checkpointLines(entry({
      state: "checkpoint",
      checkpoint: { elapsedMinutes: 60, at: "2026-12-07T02:00:00.000Z", choice: "narrow", reason: "필수 조건 보존",
        basis: { provenCandidates: 1, requiredFindings: null, differences: ["기대 0, 실제 1"], rejected: ["캐시"], remainingUSDC: "2", remainingMinutes: 60, formatFeasible: false },
        routerRecord: { source: "router", confidence: 0.72, reason: "추천" } },
    }), new Date("2026-12-07T02:10:00.000Z"));
    expect(lines.map((line) => line.text)).toEqual([
      "60분 중간 판단: 범위 축소 (경과 60분 · 2026-12-07 02:00)",
      "근거: 필수 조건 보존",
      "입증 후보 1건 · 필수 발견 미정 · 남은 비용 2.00 USDC · 남은 시간 60분 · 형식 충족 불가",
      "독립 기대값과 실제 차이: 기대 0, 실제 1",
      "탈락: 캐시",
      "판정 출처 판정 라우터 · 신뢰도 0.72 · 추천",
      "시간 한도 120분(연장 없음) · 이번 시도 종료 2026-12-07 03:00",
    ]);
    expect(lines[0]!.tone).toBe("statusWarning");
  });

  it("says when the judgment is due, overdue, or already passed in an earlier attempt", () => {
    expect(checkpointLines(entry(), new Date("2026-12-07T01:30:00.000Z"))[0]!.text).toBe("60분 중간 판단 예정 2026-12-07 02:00");
    expect(checkpointLines(entry(), new Date("2026-12-07T02:00:00.000Z"))[0]).toEqual({ text: "60분 중간 판단 기한 지남(2026-12-07 02:00): 판단 기록 없음", tone: "statusWarning" });
    expect(checkpointLines(entry({ checkpointDueAt: null }), new Date())[0]!.text).toBe("60분 중간 판단: 이전 시도에서 이미 지난 시점");
    expect(checkpointLines(entry({ state: "result", result }), new Date("2026-12-07T02:30:00.000Z"))).toHaveLength(1);
  });
});

describe("cost and result wording", () => {
  it("marks a conservative bound and lists each attempt once there is more than one", () => {
    const lines = costLines(entry({
      cost: { capUSDC: "3", incurredUSDC: "3", reservedUSDC: "0", remainingUSDC: "0", estimated: true },
      attempts: [
        { attemptId: "1".repeat(32), number: 1, state: "interrupted", agentId: "agent-1", startedAt: "x", reservedUSDC: "3", incurredUSDC: "3", estimated: true, minutesUsed: 30 },
        { attemptId: "2".repeat(32), number: 2, state: "running", agentId: "agent-2", startedAt: "x", reservedUSDC: "0", incurredUSDC: "0", estimated: false, minutesUsed: null },
      ],
    }));
    expect(lines).toEqual([
      { text: "누적 비용 3.00 USDC(보수적 상한 포함) · 예약 0.00 USDC · 남은 비용 0.00 USDC · 상한 3.00 USDC", tone: "statusWarning" },
      { text: "시도 1 · 11111111 · 중단됨 · 자동 재시작 없음 · 3.00 USDC 추정 · 30분", tone: "foregroundMuted" },
      { text: "시도 2 · 22222222 · 조사 중 · 0.00 USDC", tone: "foregroundMuted" },
    ]);
    expect(costLines(entry())).toHaveLength(1);
  });

  it("lists evidence, unverified items and the next evidence, and says a ready draft is not an approval", () => {
    const lines = resultLines(result);
    const texts = lines.map((line) => line.text);
    expect(texts).toContain("[입증] 열 선택 차이 — src/a.ts:1-2 @eeeeeee");
    expect(lines.find((line) => line.text === "[미검증] 두 번째 경로")?.tone).toBe("statusWarning");
    expect(texts).toContain("미확인 항목: 나머지 1건");
    expect(texts).toContain("다음 필요한 근거: 실제 출력");
    expect(texts).toContain("실수령 low -1.50 USDC · base 미정 · high 27.50 USDC");
    expect(lines.find((line) => line.text.startsWith("제안서 초안"))).toEqual({ text: "제안서 초안 2자 · 형식 검사 1/2 통과", tone: "statusWarning" });
    expect(texts.at(-1)).toBe(READY_DRAFT_NOTE);
    const empty = resultLines({ ...result, evidence: [], unknowns: [], nextEvidence: [], proposalDraft: null, netLow: null, netBase: null, netHigh: null, commit: null });
    expect(empty.map((line) => line.text)).toEqual([`결과 hash dddddddddddd · 등록 2026-12-07 02:30`, "증거 없음", "확인 후 이상 없음: 파서", "기각한 가설: 캐시", "미확인 항목 없음", READY_DRAFT_NOTE]);
  });

  it("shows a refusal and the resume hint in the full status", () => {
    const texts = statusLines(entry({
      state: "failed", reason: "start_failed", canResume: true,
      rejection: { code: "input_hash_mismatch", detail: "inputHash가 bundleHash와 다름", at: "2026-12-07T01:05:00.000Z", file: "research-result-v1.json" },
    }), new Date("2026-12-07T01:10:00.000Z")).map((line) => line.text);
    expect(texts[0]).toBe("시도 1 · attempt aaaaaaaa · 시작 2026-12-07 01:00 · bundle bbbbbbbbbbbb");
    expect(texts).toContain("결과 등록 거절: inputHash 불일치 — inputHash가 bundleHash와 다름 (research-result-v1.json, 2026-12-07 01:05)");
    expect(texts.at(-1)).toContain("새 attemptId");
  });
});

describe("ended research", () => {
  it("shows an earlier attempt's file as muted, not as a refusal", () => {
    const lines = statusLines(entry({ attemptNumber: 2,
      rejection: { code: "stale_previous_attempt", detail: "이전 시도 1의 파일 — 현재 시도 결과 아님", at: "2026-12-07T01:05:00.000Z", file: "research-result-v1.json" } }), new Date("2026-12-07T01:10:00.000Z"));
    expect(lines).toContainEqual({ text: "이전 시도 1의 파일 — 현재 시도 결과 아님 (research-result-v1.json)", tone: "foregroundMuted" });
    expect(lines.some((line) => line.text.startsWith("결과 등록 거절"))).toBe(false);
  });

  it("says the limits are used up instead of offering a resume", () => {
    const now = new Date("2026-12-07T03:10:00.000Z");
    const spent = statusLines(entry({ state: "interrupted", reason: "start_unconfirmed", canResume: false,
      cost: { capUSDC: "3", incurredUSDC: "3", reservedUSDC: "0", remainingUSDC: "0", estimated: true } }), now);
    expect(spent.at(-1)).toEqual({ text: "상한 소진, 재개 불가 (비용 한도, 연장 없음)", tone: "statusDanger" });
    const late = statusLines(entry({ state: "interrupted", reason: "time_limit_reached", canResume: false,
      cost: { capUSDC: "3", incurredUSDC: "1", reservedUSDC: "0", remainingUSDC: "2", estimated: true } }), now);
    expect(late.at(-1)!.text).toBe("상한 소진, 재개 불가 (시간 한도, 연장 없음)");
    expect(late.some((line) => line.text.includes("조사 재개"))).toBe(false);
    expect(statusLines(entry(), now).some((line) => line.text.includes("재개 불가"))).toBe(false);
  });
});

describe("resume message", () => {
  it("words every resume answer", () => {
    const one = entry({ attemptNumber: 2, attemptId: "f".repeat(32) });
    expect(resumeMessage({ status: "resumed", entry: one })).toEqual({ text: "시도 2로 재개했습니다 · attempt ffffffff", color: "statusSuccess" });
    expect(resumeMessage({ status: "limit_reached", limit: "time", entry: one }).text).toContain("연장 없음");
    expect(resumeMessage({ status: "limit_reached", limit: "cost", entry: one }).text).toContain("상한");
    expect(resumeMessage({ status: "registered", entry: one }).color).toBe("statusSuccess");
    expect(resumeMessage({ status: "existing", entry: one }).text).toContain("추가 비용은 없습니다");
    expect(resumeMessage({ status: "not_resumable", entry: one }).text).toBe("재개할 수 없는 상태입니다: 조사 중");
    expect(resumeMessage({ status: "blocked_capability", missing: [], entry: one }).text).toContain("blocked_capability");
    expect(resumeMessage({ status: "not_found" }).color).toBe("statusDanger");
    expect(resumeMessage({ status: "unknown-profile" }).color).toBe("statusDanger");
  });
});
