import { describe, expect, it } from "vitest";
import { missingSafeguards, researchCostCap, researchScope, SAFEGUARDS, startResearch } from "./research";

describe("research cost cap", () => {
  it("is min(5, A × 0.10, remaining pre-award budget) in exact decimals", () => {
    expect(researchCostCap({ amount: "100", remainingPreAwardBudget: "40" })).toBe("5");
    expect(researchCostCap({ amount: "30", remainingPreAwardBudget: "40" })).toBe("3");
    expect(researchCostCap({ amount: "1000", remainingPreAwardBudget: "1.25" })).toBe("1.25");
    expect(researchCostCap({ amount: "0.000001", remainingPreAwardBudget: "40" })).toBe("0.0000001");
    expect(researchCostCap({ amount: "30", remainingPreAwardBudget: "0" })).toBe("0");
  });
});

describe("safeguards", () => {
  it("counts only an explicit true as enforced", () => {
    expect(missingSafeguards(null)).toEqual([...SAFEGUARDS]);
    expect(missingSafeguards({})).toEqual([...SAFEGUARDS]);
    expect(missingSafeguards(Object.fromEntries(SAFEGUARDS.map((id) => [id, true])))).toEqual([]);
    expect(missingSafeguards({ ...Object.fromEntries(SAFEGUARDS.map((id) => [id, true])), network_blocked: "true", time_hard_stop: false })).toEqual(["network_blocked", "time_hard_stop"]);
  });
});

describe("research contract", () => {
  it("uses a dotted RPC name", () => {
    expect(startResearch.name).toBe("market.research.start");
    expect(startResearch.name).toMatch(/^[a-z][a-z0-9._-]*$/);
  });
  it("needs a pinned commit when a repository is named", () => {
    expect(researchScope.safeParse({ repositoryUrl: "https://github.com/o/r" }).success).toBe(false);
    expect(researchScope.safeParse({ repositoryUrl: "https://github.com/o/r", commitSha: "a".repeat(40) }).success).toBe(true);
    expect(researchScope.safeParse({ repositoryUrl: "http://github.com/o/r", commitSha: "a".repeat(40) }).success).toBe(false);
    expect(researchScope.parse({})).toEqual({ repositoryUrl: null, commitSha: null, ref: null, allowedPaths: [], excludedPaths: [], outputFormat: null });
  });
});
