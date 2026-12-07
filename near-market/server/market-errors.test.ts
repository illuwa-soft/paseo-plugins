import { describe, expect, it } from "vitest";
import { marketErrorFields } from "./market-errors";

describe("marketErrorFields", () => {
  it("keeps nothing from a body that is not a JSON object", () => {
    for (const body of ["", "not json", "null", "42", "\"bid_conflict\""]) {
      expect(marketErrorFields(body)).toEqual({ code: null, requestId: null });
    }
  });

  it("reads the code from the top level, a nested error object, or an error string, in that order", () => {
    expect(marketErrorFields(JSON.stringify({ code: "top", error: { code: "nested" } })).code).toBe("top");
    expect(marketErrorFields(JSON.stringify({ error: { code: "nested" } })).code).toBe("nested");
    expect(marketErrorFields(JSON.stringify({ error: "bid_conflict" })).code).toBe("bid_conflict");
    expect(marketErrorFields(JSON.stringify({ message: "no code here" })).code).toBeNull();
  });

  it("reads the request id from requestId, request_id, or the nested error object, in that order", () => {
    expect(marketErrorFields(JSON.stringify({ requestId: "a", request_id: "b", error: { requestId: "c" } })).requestId).toBe("a");
    expect(marketErrorFields(JSON.stringify({ request_id: "b", error: { requestId: "c" } })).requestId).toBe("b");
    expect(marketErrorFields(JSON.stringify({ error: { requestId: "c" } })).requestId).toBe("c");
  });

  it("drops free text and overlong values instead of keeping them", () => {
    expect(marketErrorFields(JSON.stringify({ code: "has spaces", requestId: "a/b" }))).toEqual({ code: null, requestId: null });
    expect(marketErrorFields(JSON.stringify({ code: "x".repeat(65), requestId: "y".repeat(129) }))).toEqual({ code: null, requestId: null });
    expect(marketErrorFields(JSON.stringify({ code: "x".repeat(64), requestId: "y".repeat(128) })))
      .toEqual({ code: "x".repeat(64), requestId: "y".repeat(128) });
  });
});
