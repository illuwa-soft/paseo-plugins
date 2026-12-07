import { describe, expect, it } from "vitest";
import { SAFEGUARDS } from "../shared/research";
import { budgetLine, canResearch, costLine, inputBlockLabel, researchView, safeguardLabel } from "./research-view";

const cost = { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "0", remainingUSDC: "3" };
const hash = "b".repeat(64);

describe("research view", () => {
  it("shows a capability block with every missing safeguard and the costs, and offers no agent", () => {
    const view = researchView({ status: "blocked_capability", missing: [...SAFEGUARDS], bundleHash: hash, claimKey: "k", cost });
    expect(view).toEqual({
      title: "조사 에이전트 만들지 않음 (blocked_capability)", color: "statusDanger", agentId: null,
      lines: [
        "부족한 보호 장치: 격리 파일시스템, 도구 allowlist, 네트워크 차단(사전 지정 공개 GET만), 비용 계량·사전 예약, 시간 hard stop, 쓰기 credential 부재",
        "조사비 상한 3.00 USDC · 이미 든 비용 0.00 USDC · 예약 0.00 USDC · 남은 비용 3.00 USDC",
        "bundle bbbbbbbbbbbb",
      ],
    });
  });
  it("lists each blocked input with its detail", () => {
    expect(researchView({ status: "blocked_input", reasons: [{ code: "criteria_hash_mismatch", detail: "C54WwuoGVEIV 전문" }, { code: "amount_missing", detail: "제안 예정액(A)" }] }))
      .toEqual({ title: "조사 시작 안 함 (blocked_input)", color: "statusDanger", agentId: null,
        lines: ["기준 원문 hash 불일치: C54WwuoGVEIV 전문", "제안 예정액(A) 없음: 제안 예정액(A)"] });
  });
  it("links a started or existing research agent and marks a failed start as not restarted", () => {
    const reserved = { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "3", remainingUSDC: "0" };
    expect(researchView({ status: "started", agentId: "a1", bundleHash: hash, claimKey: "k", cost: reserved })).toMatchObject({ color: "statusSuccess", agentId: "a1" });
    expect(researchView({ status: "existing", state: "running", agentId: "a1", bundleHash: hash, claimKey: "k", cost: reserved }))
      .toMatchObject({ title: "같은 입력의 조사가 이미 진행 중입니다", color: "statusSuccess", agentId: "a1" });
    expect(researchView({ status: "existing", state: "starting", agentId: null, bundleHash: hash, claimKey: "k", cost: reserved })).toMatchObject({ color: "statusWarning", agentId: null });
    expect(researchView({ status: "existing", state: "failed", agentId: null, bundleHash: hash, claimKey: "k", cost: reserved }).title).toContain("자동으로 다시 시작하지 않습니다");
    expect(researchView({ status: "unknown-profile" }).color).toBe("statusDanger");
  });
  it("labels every safeguard and input code, and rounds costs only for display", () => {
    expect(SAFEGUARDS.map(safeguardLabel).every((label) => label.length > 0)).toBe(true);
    expect(inputBlockLabel("budget_exhausted")).toBe("조사비 상한 0: 예약할 비용 없음");
    expect(costLine({ capUSDC: "0.0000001", incurredUSDC: "0", reservedUSDC: "0.0000001", remainingUSDC: "0" })).toBe("조사비 상한 0.00 USDC · 이미 든 비용 0.00 USDC · 예약 0.00 USDC · 남은 비용 0.00 USDC");
  });
  it("shows a missing budget as blocking paid research", () => {
    expect(budgetLine(null)).toBe("남은 선정 전 예산 없음: 유료 조사를 시작하지 않습니다");
    expect(budgetLine({ remainingPreAwardBudget: "12.5", updatedAt: null })).toBe("남은 선정 전 예산 12.50 USDC");
  });
  it("offers research on pass and hold rows only", () => {
    expect([canResearch("pass"), canResearch("hold"), canResearch("exclude")]).toEqual([true, true, false]);
  });
});
