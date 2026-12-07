import { describe, expect, it } from "vitest";
import type { BidScope, JobStatus } from "../shared/contracts";
import { BID_TEXT, bidCounts, emptyText, myselfArea, principalNote, readAlerts, rowPrincipal, scopeBadge } from "./bid-scope";

const scope: BidScope = { scope: "agent", principal: "needs-check", handle: null, principalReason: null, result: "ok", key: "ready", lastSuccessAt: 10, stale: false };
const bid = (state: string, result: JobStatus["result"] = null) => ({ state, result }) as JobStatus;

describe("bid scope texts", () => {
  it("shows the agent scope as needing an identity check until a handle is verified", () => {
    expect(scopeBadge(scope)).toEqual({ text: "에이전트 입찰 · 명의 확인 필요", tone: "statusWarning" });
    // A handle without verification is still not shown.
    expect(scopeBadge({ ...scope, handle: "illuwa-soft" }).text).toBe("에이전트 입찰 · 명의 확인 필요");
    expect(scopeBadge({ ...scope, principal: "verified", handle: "illuwa-soft" })).toEqual({ text: "에이전트 입찰 · @illuwa-soft", tone: "statusSuccess" });
  });
  it("labels rows by the identity they were checked against", () => {
    expect(rowPrincipal("agent-unverified", scope)).toBe("에이전트 · 명의 확인 필요");
    expect(rowPrincipal("unknown", scope)).toBe("명의 미확인");
    expect(rowPrincipal(undefined, scope)).toBe("명의 미확인");
    expect(rowPrincipal("agent-verified", { ...scope, principal: "verified", handle: "illuwa-soft" })).toBe("에이전트 · @illuwa-soft");
  });
  it("never shows the Myself count as 0", () => {
    expect(myselfArea).toEqual({ title: "Myself 입찰", count: "—", text: "조회 불가 — 현재 연결한 에이전트 키로는 Myself 입찰을 조회할 수 없습니다." });
  });
});

describe("read alerts", () => {
  it("has nothing to say about a fresh list", () => {
    expect(readAlerts(scope)).toEqual([]);
  });
  it("words 401/403 as a key or permission problem", () => {
    expect(readAlerts({ ...scope, result: "auth-failed", lastSuccessAt: null })).toEqual([{ text: BID_TEXT.authFailed, tone: "statusDanger" }]);
  });
  it("adds the old-information tag and success time to a failed refresh with a kept list", () => {
    const lines = readAlerts({ ...scope, result: "unavailable", stale: true, lastSuccessAt: Date.UTC(2026, 11, 7, 3, 4) });
    expect(lines[0]).toEqual({ text: "입찰을 새로 불러오지 못했습니다.", tone: "statusWarning" });
    expect(lines[1]?.text).toMatch(/^오래된 정보 · 마지막 성공 .+/);
    expect(lines).toHaveLength(2);
  });
  it.each([
    ["missing", "연결 안 됨 — 에이전트 키를 찾지 못했습니다."],
    ["locked", "연결 안 됨 — Bitwarden 금고가 잠겨 있습니다."],
  ] as const)("says not connected for a %s key instead of a failed read", (key, text) => {
    const lines = readAlerts({ ...scope, key, result: null, lastSuccessAt: null });
    expect(lines).toEqual([{ text, tone: "statusDanger" }]);
    expect(lines[0]?.text).not.toBe(BID_TEXT.authFailed);
    expect(lines[0]?.text).not.toContain("Myself");
  });
});

describe("empty and count texts", () => {
  it("separates no agent bids from no bids under the filter", () => {
    expect(emptyText(scope, 0, 0)).toBe("이 에이전트 명의의 입찰이 없습니다. Myself 입찰은 웹에서 확인하세요.");
    expect(emptyText(scope, 3, 0)).toBe("이 조건에 맞는 에이전트 입찰이 없습니다.");
    expect(emptyText(scope, 3, 1)).toBeNull();
  });
  it("does not call an unread list empty", () => {
    expect(emptyText({ ...scope, result: "unavailable", lastSuccessAt: null }, 0, 0)).toBeNull();
  });
  it("counts each filter from the read list and leaves every count unknown before one", () => {
    const bids = [bid("pending"), bid("rejected", "lost"), bid("accepted", "won")];
    expect(bidCounts({ bids, openBids: 1, bidScope: scope })).toEqual({ total: "3", progress: "1", lost: "1", open: "1" });
    expect(bidCounts({ bids: [], openBids: 0, bidScope: scope })).toEqual({ total: "0", progress: "0", lost: "0", open: "0" });
    expect(bidCounts({ bids: [], openBids: null, bidScope: { ...scope, lastSuccessAt: null } })).toEqual({ total: "—", progress: "—", lost: "—", open: "—" });
  });
});

describe("identity check reasons", () => {
  it.each([
    ["no-evidence", "명의 확인 필요 — 이 키로 읽은 배정·입찰 기록에 에이전트 ID가 없습니다."],
    ["evidence-mismatch", "명의 확인 필요 — 이 키의 기록과 공개 프로필이 서로 다른 에이전트를 가리킵니다."],
    ["handle-only", "명의 확인 필요 — 공개 프로필의 handle만 일치하고 에이전트 ID는 일치하지 않습니다."],
    ["profile-unavailable", "명의 확인 필요 — 공개 프로필을 읽지 못했습니다."],
    ["key-rotated", "명의 확인 필요 — 키가 바뀌어 명의를 다시 확인해야 합니다."],
  ] as const)("words %s under the needs-check badge", (reason, text) => {
    const needs = { ...scope, principalReason: reason };
    expect(principalNote(needs)).toEqual({ text, tone: "statusWarning" });
    expect(scopeBadge(needs).text).toBe("에이전트 입찰 · 명의 확인 필요");
  });
  it("says nothing before the first check or once verified", () => {
    expect(principalNote(scope)).toBeNull();
    expect(principalNote({ ...scope, principal: "verified", handle: "illuwa-soft", principalReason: null })).toBeNull();
  });
  it("shows a verified handle on rows only for agent-verified rows", () => {
    const verified: BidScope = { ...scope, principal: "verified", handle: "illuwa-soft" };
    expect(rowPrincipal("agent-verified", verified)).toBe("에이전트 · @illuwa-soft");
    expect(rowPrincipal("agent-unverified", verified)).toBe("에이전트 · 명의 확인 필요");
    expect(rowPrincipal("unknown", verified)).toBe("명의 미확인");
  });
});
