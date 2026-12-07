import { describe, expect, it } from "vitest";
import { handleMatches, NonceBook, type NonceScope } from "./nonce";

const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const scope: NonceScope = {
  handle: "illuwa-soft", approvalId: "f".repeat(32), jobId: "job-1", revision: 2, payloadHash: "a".repeat(64), amount: "30", principalHandle: "illuwa-agent",
};
const present = (nonce: string, patch: Record<string, unknown> = {}) => ({
  handle: scope.handle, approvalId: scope.approvalId, revision: scope.revision, payloadHash: scope.payloadHash, nonce, amount: "30", principalHandle: "@illuwa-agent", ...patch,
});

describe("NonceBook", () => {
  it("issues an unguessable nonce that is spent by its first matching use", () => {
    const book = new NonceBook();
    const issued = book.issue(scope, T0);
    expect(issued.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toBe(T0 + 10 * 60_000);
    expect(new NonceBook().issue(scope, T0).value).not.toBe(issued.value);
    expect(book.take(present(issued.value), T0 + 1)).toEqual({ ok: true, scope: expect.objectContaining(scope) });
    expect(book.take(present(issued.value), T0 + 2)).toMatchObject({ ok: false, reasons: [{ code: "nonce_used" }] });
  });

  it("refuses an unknown, expired or foreign nonce", () => {
    const book = new NonceBook();
    expect(book.take(present("guess"), T0)).toMatchObject({ ok: false, reasons: [{ code: "nonce_unknown" }] });
    const issued = book.issue(scope, T0);
    expect(book.take(present(issued.value, { revision: 3 }), T0)).toMatchObject({ ok: false, reasons: [{ code: "nonce_mismatch" }] });
    expect(book.take(present(issued.value, { payloadHash: "b".repeat(64) }), T0)).toMatchObject({ ok: false, reasons: [{ code: "nonce_mismatch" }] });
    expect(book.take(present(issued.value, { handle: "other" }), T0)).toMatchObject({ ok: false, reasons: [{ code: "nonce_mismatch" }] });
    expect(book.take(present(issued.value), T0 + 10 * 60_000)).toMatchObject({ ok: false, reasons: [{ code: "nonce_expired" }] });
    // A restart is a new book: every earlier nonce is unknown.
    expect(new NonceBook().take(present(issued.value), T0)).toMatchObject({ ok: false, reasons: [{ code: "nonce_unknown" }] });
  });

  it("voids an unused nonce once the same approval's screen gets a new one", () => {
    const book = new NonceBook();
    const first = book.issue(scope, T0);
    const other = book.issue({ ...scope, approvalId: "0".repeat(32) }, T0);
    const second = book.issue({ ...scope, revision: 3 }, T0 + 1);
    expect(book.take(present(first.value), T0 + 2)).toMatchObject({ ok: false, reasons: [{ code: "nonce_superseded" }] });
    // Another approval's nonce stays usable, and a spent nonce is still reported as used.
    expect(book.take({ ...present(other.value), approvalId: "0".repeat(32) }, T0 + 2)).toMatchObject({ ok: true });
    expect(book.take(present(second.value, { revision: 3 }), T0 + 2)).toMatchObject({ ok: true });
    book.issue(scope, T0 + 3);
    expect(book.take(present(second.value, { revision: 3 }), T0 + 4)).toMatchObject({ ok: false, reasons: [{ code: "nonce_used" }] });
  });

  it("refuses re-typed values that are not exactly the revision's, and keeps the nonce for a corrected try", () => {
    const book = new NonceBook();
    const issued = book.issue(scope, T0);
    expect(book.take(present(issued.value, { amount: "30.0", principalHandle: "@Illuwa-agent" }), T0)).toEqual({ ok: false, reasons: [
      { code: "amount_mismatch", detail: "다시 입력한 금액이 승인 후보의 정규화 금액과 정확히 같지 않습니다" },
      { code: "handle_mismatch", detail: "다시 입력한 @handle이 입찰 명의와 정확히 같지 않습니다" },
    ] });
    for (const amount of [" 30", "30 ", "3e1", "30.000000"]) expect(book.take(present(issued.value, { amount }), T0)).toMatchObject({ ok: false, reasons: [{ code: "amount_mismatch" }] });
    expect(book.take(present(issued.value, { principalHandle: "illuwa-agent" }), T0)).toMatchObject({ ok: true });
  });

  it("matches a handle with at most one leading @ and nothing else changed", () => {
    expect(handleMatches("@illuwa-agent", "illuwa-agent")).toBe(true);
    expect(handleMatches("illuwa-agent", "illuwa-agent")).toBe(true);
    for (const typed of ["@@illuwa-agent", " @illuwa-agent", "@illuwa-agent ", "ILLUWA-AGENT", ""]) expect(handleMatches(typed, "illuwa-agent")).toBe(false);
  });
});
