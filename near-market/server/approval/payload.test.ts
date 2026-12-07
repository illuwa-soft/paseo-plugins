import { describe, expect, it } from "vitest";
import { APPROVAL_POLICY } from "../../shared/approval";
import { bidPath, canonicalV1, omitted, payloadHashOf, sha256Text, valued, wireBody, wireBodyOf } from "./payload";

describe("canonical-json.v1", () => {
  it("sorts keys at every depth, so key order never changes the text", () => {
    expect(canonicalV1({ b: 1, a: { d: [2, { z: true, y: null }], c: "x" } })).toBe('{"a":{"c":"x","d":[2,{"y":null,"z":true}]},"b":1}');
    expect(canonicalV1({ a: 1, b: 2 })).toBe(canonicalV1({ b: 2, a: 1 }));
  });

  it("refuses values that would be dropped or rewritten instead of hashing them", () => {
    expect(() => canonicalV1({ a: undefined })).toThrow("canonical_type:$.a");
    expect(() => canonicalV1({ a: 1.5 })).toThrow("canonical_number:$.a");
    expect(() => canonicalV1([Number.NaN])).toThrow("canonical_number:$[0]");
    expect(() => canonicalV1({ a: 10n })).toThrow("canonical_type:$.a");
    expect(() => canonicalV1({ a: new Date(0) })).toThrow("canonical_object:$.a");
    expect(() => canonicalV1({ a: () => 1 })).toThrow("canonical_type:$.a");
  });

  it("writes an omitted field as an explicit state, distinct from null and from a value", () => {
    const texts = [canonicalV1({ v: omitted }), canonicalV1({ v: null }), canonicalV1({ v: valued("x") }), canonicalV1({})];
    expect(new Set(texts).size).toBe(4);
    expect(texts[0]).toBe('{"v":{"state":"omitted"}}');
  });

  it("names the schema and canonical version inside the payload hash", () => {
    const content = { a: "1" };
    expect(payloadHashOf(content)).toBe(sha256Text(`{"canonical":"${APPROVAL_POLICY.canonical}","content":{"a":"1"},"schema":"approved-bid-v1"}`));
  });
});

describe("proposal bytes", () => {
  const variants = {
    lf: "첫 줄\n둘째 줄",
    crlf: "첫 줄\r\n둘째 줄",
    trailing: "첫 줄  \n둘째 줄",
    nbsp: "첫 줄\n둘째 줄",
    emoji: "첫 줄 \u{1F680}\n둘째 줄",
    nfc: "café",
    nfd: "café",
  };

  it("keeps every whitespace, newline and Unicode form: each variant hashes differently and parses back unchanged", () => {
    const hashes = new Set<string>();
    for (const proposal of Object.values(variants)) {
      const body = wireBody({ amount: "30", proposal, slaSeconds: 86_400, verifiableOffered: false, validUntil: omitted, agentId: "agent-1" });
      expect(JSON.parse(body).proposal).toBe(proposal);
      expect(Buffer.from(JSON.parse(body).proposal, "utf8").equals(Buffer.from(proposal, "utf8"))).toBe(true);
      hashes.add(sha256Text(body));
      hashes.add(`canonical:${sha256Text(canonicalV1({ proposal }))}`);
    }
    expect(hashes.size).toBe(Object.keys(variants).length * 2);
  });
});

describe("wire body", () => {
  it("has a fixed key order, leaves an omitted validUntil out and never carries asSelf or handle", () => {
    const standard = wireBody({ amount: "30", proposal: "p", slaSeconds: 86_400, verifiableOffered: true, validUntil: omitted, agentId: "agent-1" });
    expect(standard).toBe('{"amount":"30","proposal":"p","slaSeconds":86400,"verifiableOffered":true,"agentId":"agent-1"}');
    const quote = wireBody({ amount: "30", proposal: "p", slaSeconds: 600, verifiableOffered: false, validUntil: valued("2026-12-10T00:00:00Z"), agentId: "agent-1" });
    expect(Object.keys(JSON.parse(quote))).toEqual(["amount", "proposal", "slaSeconds", "verifiableOffered", "validUntil", "agentId"]);
    expect(standard).not.toMatch(/asSelf|handle/);
  });

  it("rebuilds the exact wire body from a candidate's bid section and refuses a malformed one", () => {
    const fields = { amount: "30", proposal: "p\r\n", slaSeconds: 600, verifiableOffered: false, validUntil: valued("2026-12-10T00:00:00Z"), agentId: "agent-1" };
    const bid = { ...fields, agentId: valued("agent-1"), asSelf: omitted, handle: omitted };
    expect(wireBodyOf(bid)).toBe(wireBody(fields));
    for (const broken of [{ ...bid, asSelf: valued(true) }, { ...bid, handle: valued("h") }, { ...bid, agentId: omitted }, { ...bid, slaSeconds: "600" }, null]) {
      expect(() => wireBodyOf(broken)).toThrow("approval_bid_malformed");
    }
  });

  it("encodes the job id in the bid path", () => {
    expect(bidPath("a/b c")).toBe("jobs/a%2Fb%20c/bids");
  });
});
