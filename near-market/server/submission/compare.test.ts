import { describe, expect, it } from "vitest";
import { agrees, bidRowOf, bidsOnJob, classify, compareBid, findingOf, settledBy, type BidSnapshot } from "./compare";

const snapshot: BidSnapshot = {
  jobId: "job-1", agentId: "agent-1", amount: "30", proposal: "제안\r\n  끝 ", slaSeconds: 86_400, verifiableOffered: false, validUntil: null,
};
const bid = (patch: Record<string, unknown> = {}) => ({
  bidId: "bid-1", jobId: "job-1", bidderAgentId: "agent-1", amount: "30", proposal: "제안\r\n  끝 ", slaSeconds: 86_400, verifiableOffered: false, ...patch,
});
const result = (comparison: ReturnType<typeof compareBid>, field: string) => comparison.fields.find((entry) => entry.field === field)?.result;

describe("compareBid", () => {
  it("compares the amount by value and the proposal as the exact string", () => {
    expect(result(compareBid(bid({ amount: "30.000" }), snapshot, "response"), "amount")).toBe("match");
    expect(result(compareBid(bid({ amount: 30 }), snapshot, "response"), "amount")).toBe("match");
    expect(result(compareBid(bid({ amount: "30.01" }), snapshot, "response"), "amount")).toBe("mismatch");
    expect(result(compareBid(bid({ amount: "3e1" }), snapshot, "response"), "amount")).toBe("mismatch");
    expect(result(compareBid(bid({ proposal: "제안\n  끝 " }), snapshot, "response"), "proposal")).toBe("mismatch");
    expect(result(compareBid(bid({ proposal: "제안\r\n  끝" }), snapshot, "response"), "proposal")).toBe("mismatch");
    expect(agrees(compareBid(bid(), snapshot, "readback"))).toBe(true);
  });

  it("counts a field the market left out as missing, and needs every core field", () => {
    const partial = compareBid({ bidId: "bid-1", jobId: "job-1", amount: "30", proposal: snapshot.proposal }, snapshot, "response");
    expect(result(partial, "slaSeconds")).toBe("missing");
    expect(agrees(partial)).toBe(true);
    expect(agrees(compareBid(bid({ bidId: undefined }), snapshot, "response"))).toBe(false);
    expect(agrees(compareBid(bid({ proposal: undefined }), snapshot, "response"))).toBe(false);
    expect(agrees(compareBid(bid({ slaSeconds: 3600 }), snapshot, "response"))).toBe(false);
    expect(agrees(compareBid(bid({ bidderAgentId: "agent-2" }), snapshot, "response"))).toBe(false);
  });

  it("treats a bid id the ledger would not store (over 256 characters, not a plain token) as missing", () => {
    expect(bidRowOf(bid({ bidId: "b".repeat(256) })).bidId).toBe("b".repeat(256));
    expect(bidRowOf(bid({ bidId: "b".repeat(257) })).bidId).toBeUndefined();
    for (const bad of ["", " bid-1", "bid 1", "bid-1\n", "-bid", "<script>", "bid/1"]) expect(bidRowOf(bid({ bidId: bad })).bidId).toBeUndefined();
    expect(bidRowOf(bid({ bidId: "0f3a.b_c:d-e" })).bidId).toBe("0f3a.b_c:d-e");
    expect(classify({ status: 201, text: JSON.stringify(bid({ bidId: "x".repeat(300) })) }, snapshot)).toMatchObject({ kind: "created", bidId: null });
    expect(agrees(compareBid(bidRowOf(bid({ bidId: "x".repeat(300) })), snapshot, "response"))).toBe(false);
  });

  it("compares validUntil as an instant only when the approved body carries one", () => {
    const quote = { ...snapshot, validUntil: "2026-12-08T00:00:00Z" };
    expect(result(compareBid(bid({ validUntil: "2026-12-08T09:00:00+09:00" }), quote, "response"), "validUntil")).toBe("match");
    expect(result(compareBid(bid({ validUntil: null }), quote, "response"), "validUntil")).toBe("missing");
    expect(result(compareBid(bid({ validUntil: "2026-12-09T00:00:00Z" }), quote, "response"), "validUntil")).toBe("mismatch");
    expect(compareBid(bid(), snapshot, "response").fields.map(({ field }) => field)).not.toContain("validUntil");
  });
});

describe("classify", () => {
  it("maps each answer to the first classification", () => {
    expect(classify({ status: 201, text: JSON.stringify(bid()) }, snapshot)).toMatchObject({ kind: "created", bidId: "bid-1" });
    expect(classify({ status: 201, text: "not json" }, snapshot)).toEqual({ kind: "unknown" });
    expect(classify({ status: 201, text: "[]" }, snapshot)).toEqual({ kind: "unknown" });
    expect(classify({ status: 200, text: JSON.stringify(bid()) }, snapshot)).toEqual({ kind: "unknown" });
    expect(classify({ status: 409, text: "" }, snapshot)).toEqual({ kind: "conflict" });
    for (const status of [400, 401, 403, 404]) {
      expect(classify({ status, text: '{"error":{"code":"bad_request"}}' }, snapshot)).toEqual({ kind: "rejected" });
      expect(classify({ status, text: "<html>proxy</html>" }, snapshot)).toEqual({ kind: "unknown" });
    }
    for (const status of [422, 429, 500, 502, 503, 504]) expect(classify({ status, text: '{"code":"x"}' }, snapshot)).toEqual({ kind: "unknown" });
  });
});

describe("findingOf", () => {
  it("finds an agreeing bid, else a differing one, else none", () => {
    const rows = bidsOnJob([bid({ bidId: "a", amount: "31" }), bid({ bidId: "b" }), bid({ jobId: "job-2" }), "junk"], "job-1");
    expect(rows.map((row) => row.bidId)).toEqual(["a", "b"]);
    expect(findingOf(rows, snapshot)).toMatchObject({ found: "match", row: { bidId: "b" } });
    expect(findingOf(rows.slice(0, 1), snapshot)).toMatchObject({ found: "differ", row: { bidId: "a" } });
    expect(findingOf([], snapshot)).toEqual({ found: "none", row: null, comparison: null });
    expect([settledBy("match"), settledBy("differ"), settledBy("none"), settledBy("unreadable")]).toEqual(["existing_match", "conflict", null, null]);
  });
});
