import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ApprovalView } from "../shared/approval";
import { attemptStates, submitRefusalCodes, type AttemptView } from "../shared/submission";
import {
  attemptLines, attemptMeaning, attemptReadLines, attemptStateLabel, attemptTone, canSubmit, SUBMIT_NOTE, submitLines, submitRefusalLabel, submitRequestOf,
} from "./submission-view";

const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const approval: ApprovalView = {
  eventId: "33333333-3333-4333-8333-333333333333", approvalId: "f".repeat(32), revision: 2, payloadHash: "a".repeat(64),
  approvedAt: "2026-12-07T01:00:00.000Z", expiresAt: "2026-12-07T01:10:00.000Z", expiresBy: "ttl", approverId: "host-1/conn-1", state: "approved", staleReasons: [],
};
const attempt: AttemptView = {
  attemptId: "44444444-4444-4444-8444-444444444444", approvalEventId: approval.eventId, approvalId: approval.approvalId, jobId: "job-1", revision: 2,
  payloadHash: "a".repeat(64), state: "confirmed_submitted", basis: "response", startedAt: "2026-12-07T01:02:00.000Z", updatedAt: "2026-12-07T01:02:01.000Z",
  request: { method: "POST", url: "https://market.near.ai/v1/jobs/job-1/bids", contentType: "application/json", bodySha256: "b".repeat(64) },
  httpStatus: 201, marketError: null, bidId: "bid-1",
  comparisons: [{ source: "response", fields: [{ field: "amount", result: "match" }, { field: "proposal", result: "match" }] }],
  reconcile: null, locked: false, active: false,
};

describe("bid submission view (#78)", () => {
  it("labels every attempt state and refusal in Korean and maps each state to a theme tone", () => {
    expect(attemptStates.map(attemptStateLabel)).toEqual(["제출 중", "제출 확인", "전송됨 · 미검증", "기존 입찰과 일치", "충돌", "거절됨", "결과 불명"]);
    expect(attemptStates.map(attemptTone)).toEqual([
      "foregroundMuted", "statusSuccess", "statusWarning", "statusSuccess", "statusDanger", "statusDanger", "statusWarning",
    ]);
    for (const code of submitRefusalCodes) expect(submitRefusalLabel(code)).toMatch(/[가-힣]/);
    expect(SUBMIT_NOTE).toContain("기본으로 꺼져 있습니다");
    expect(SUBMIT_NOTE).toContain("다시 보내지 않고");
  });

  it("shows a confirmed attempt with its request, answer and comparisons", () => {
    expect(attemptLines(attempt)).toEqual([
      { text: "제출 상태: 제출 확인", tone: "statusSuccess" },
      { text: "응답과 내 입찰 목록 모두에서 승인한 금액·제안서와 같은 입찰을 확인했습니다.", tone: "foregroundMuted" },
      { text: "시도 44444444 · r2 · 시작 2026-12-07 01:02:00 UTC · 갱신 2026-12-07 01:02:01 UTC", tone: "foregroundMuted" },
      { text: `요청 POST https://market.near.ai/v1/jobs/job-1/bids · application/json · 본문 SHA-256 ${"b".repeat(12)}…`, tone: "foregroundMuted" },
      { text: "근거 POST 응답 · HTTP 201 · bidId bid-1", tone: "foregroundMuted" },
      { text: "응답: 승인 내용과 모두 일치", tone: "foregroundMuted" },
    ]);
  });

  it("names differing and missing fields, the error code and requestId, the re-reads and the job lock", () => {
    const unclear: AttemptView = {
      ...attempt, state: "unknown_submission", basis: "reconcile", httpStatus: null, bidId: null, locked: true, active: true,
      marketError: { code: "internal", requestId: "req-1" },
      comparisons: [{ source: "readback", fields: [{ field: "amount", result: "mismatch" }, { field: "proposal", result: "match" }, { field: "slaSeconds", result: "missing" }] }],
      reconcile: { reads: 3, found: "none" },
    };
    const lines = attemptLines(unclear);
    expect(lines[0]).toEqual({ text: "제출 상태: 결과 불명 · 확인 진행 중", tone: "statusWarning" });
    expect(lines[1]!.text).toContain("다시 보내지 않으며");
    expect(lines.slice(4)).toEqual([
      { text: "근거 내 입찰 목록 재확인 · HTTP 응답 없음 · 오류 코드 internal · requestId req-1", tone: "foregroundMuted" },
      { text: "내 입찰 목록: 다름 금액 · 없음 SLA", tone: "statusDanger" },
      { text: "내 입찰 목록 재확인 3/3회 · 입찰 없음", tone: "foregroundMuted" },
      { text: "이 잡은 새 제출이 막혀 있습니다. 시장 화면에서 결과를 확인하세요.", tone: "statusWarning" },
    ]);
    // A fresh `submitting` attempt has no answer yet, so no answer line.
    const submitting = attemptLines({ ...attempt, state: "submitting", basis: null, httpStatus: null, bidId: null, comparisons: [], locked: true });
    expect(submitting.map(({ text }) => text).join("\n")).not.toContain("HTTP");
    expect(submitting.at(-1)!.tone).toBe("statusWarning");
  });

  it("says that nothing was sent for a disabled switch or a refusal, and shows the same attempt again for a repeat", () => {
    expect(submitLines({ status: "writes_disabled", reason: "default_off" })).toEqual([{ text: "제출 기능이 꺼져 있습니다(기본값). 아무것도 보내지 않았습니다.", tone: "foregroundMuted" }]);
    for (const reason of ["settings_unreadable", "pilot_without_job"] as const) {
      expect(submitLines({ status: "writes_disabled", reason })[0]!.text).toContain("아무것도 보내지 않았습니다");
    }
    expect(submitLines({ status: "unknown-profile" })[0]!.tone).toBe("statusDanger");
    expect(submitLines({ status: "refused", reasons: [{ code: "duplicate_bid", detail: "d1" }, { code: "capacity_changed", detail: "d2" }] })).toEqual([
      { text: "보내지 않았습니다 · 이미 이 잡에 내 입찰 있음: d1", tone: "statusDanger" },
      { text: "조사 뒤 작업량 증가: d2", tone: "statusDanger" },
    ]);
    expect(submitLines({ status: "attempt", created: true, attempt })).toEqual(attemptLines(attempt));
    expect(submitLines({ status: "attempt", created: false, attempt })[0]).toEqual({
      text: "이 승인은 이미 제출 시도에 쓰였습니다. 같은 시도를 보여 주며 다시 보내지 않았습니다.", tone: "foregroundMuted",
    });
  });

  it("never says an existing match was not sent: it always follows this attempt's POST", () => {
    for (const basis of ["response", "conflict_readback", "reconcile", "restart"] as const) {
      const text = attemptMeaning({ state: "existing_match", basis });
      expect(text).not.toContain("새로 보내지 않았습니다");
      expect(text).toContain("다시 보내지 않습니다");
    }
    expect(attemptMeaning({ state: "existing_match", basis: "conflict_readback" })).toContain("409");
    expect(attemptMeaning({ state: "existing_match", basis: "reconcile" })).toContain("불분명");
    expect(attemptMeaning({ state: "existing_match", basis: "restart" })).toContain("재시작");
    expect(attemptMeaning({ state: "sent_unverified", basis: "response" })).toContain("새 제출을 막습니다");
  });

  it("words the attempt reads", () => {
    expect(attemptReadLines({ status: "none" })).toEqual([{ text: "제출 시도 없음", tone: "foregroundMuted" }]);
    expect(attemptReadLines({ status: "ledger_corrupt" })[0]!.tone).toBe("statusDanger");
    expect(attemptReadLines({ status: "unknown-profile" })[0]!.tone).toBe("statusDanger");
    expect(attemptReadLines({ status: "attempt", attempt })).toEqual(attemptLines(attempt));
  });

  it("enables submit only for an approved, unexpired approval without an attempt", () => {
    const now = new Date(T0 + 60_000);
    expect(canSubmit(approval, null, now)).toBe(true);
    expect(canSubmit(null, null, now)).toBe(false);
    for (const state of ["expired", "stale", "consumed"] as const) expect(canSubmit({ ...approval, state }, null, now)).toBe(false);
    expect(canSubmit(approval, attempt, now)).toBe(false);
    // An attempt of an older approval event does not block a new approval.
    expect(canSubmit(approval, { ...attempt, approvalEventId: "other" }, now)).toBe(true);
    expect(canSubmit(approval, null, new Date(T0 + 10 * 60_000))).toBe(false);
    expect(canSubmit(approval, null, new Date(Number.NaN))).toBe(false);
  });

  it("asks to consume exactly the shown approval event, and carries no amount, token or approved flag", () => {
    const request = submitRequestOf("illuwa-soft", approval);
    expect(request).toEqual({ handle: "illuwa-soft", approvalId: approval.approvalId, eventId: approval.eventId, revision: 2, payloadHash: approval.payloadHash });
    expect(JSON.stringify(request)).not.toMatch(/approved|amount|token|Bearer/);
  });

  it("has exactly two buttons, submit and refresh, and no withdraw, edit or rebid control", async () => {
    const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "submission.tsx"), "utf8");
    expect(source.match(/accessibilityRole="button"/g)).toHaveLength(2);
    expect(source).toContain("\"이 승인으로 입찰 제출\"");
    expect(source).toContain("상태 새로고침");
    expect(source).not.toMatch(/철회|재입찰|withdraw|rebid|PATCH|DELETE|cancel/i);
    // Colors come from the theme only.
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  });
});
