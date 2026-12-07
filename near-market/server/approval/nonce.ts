import { randomBytes } from "node:crypto";
import { APPROVAL_RECORD_POLICY } from "../../shared/approval";

/** What a nonce was issued for: one profile, one approval revision and the values the screen showed. */
export interface NonceScope {
  handle: string;
  approvalId: string;
  jobId: string;
  revision: number;
  payloadHash: string;
  /** The revision's normalized amount and principal handle the operator must type again. */
  amount: string;
  principalHandle: string;
}

interface Grant extends NonceScope { expiresAt: number; used: boolean; superseded: boolean }

export interface Presented {
  handle: string;
  approvalId: string;
  revision: number;
  payloadHash: string;
  nonce: string;
  amount: string;
  principalHandle: string;
}

export type NonceRefusal = { code: "nonce_unknown" | "nonce_used" | "nonce_superseded" | "nonce_expired" | "nonce_mismatch" | "amount_mismatch" | "handle_mismatch"; detail: string };
export type Taken = { ok: true; scope: NonceScope } | { ok: false; reasons: NonceRefusal[] };

/** A typed handle may carry one leading "@"; nothing else is trimmed or case-folded. */
export function handleMatches(typed: string, handle: string): boolean {
  return (typed.startsWith("@") ? typed.slice(1) : typed) === handle;
}

/**
 * One-time nonces the server issues to the approval screen. They live in memory only: a restart
 * forgets every nonce, so any nonce from before it is refused as unknown. A nonce is spent the
 * moment a call presents it with matching scope and re-typed values, whatever happens after, so
 * one nonce can never record two approvals.
 */
export class NonceBook {
  private readonly grants = new Map<string, Grant>();

  issue(scope: NonceScope, now: number): { value: string; expiresAt: number } {
    // Spent and expired grants are kept one extra lifetime so a late reuse is reported as such.
    for (const [value, grant] of this.grants) if (grant.expiresAt + APPROVAL_RECORD_POLICY.nonceTtlMs <= now) this.grants.delete(value);
    // Only the latest screen of an approval can approve: an unused nonce issued before it is void.
    for (const grant of this.grants.values()) if (grant.handle === scope.handle && grant.approvalId === scope.approvalId && !grant.used) grant.superseded = true;
    const value = randomBytes(32).toString("base64url");
    const expiresAt = now + APPROVAL_RECORD_POLICY.nonceTtlMs;
    this.grants.set(value, { ...scope, expiresAt, used: false, superseded: false });
    return { value, expiresAt };
  }

  /**
   * Checks a presented nonce and the re-typed values, and spends the nonce when everything matches.
   * Synchronous, so two concurrent calls cannot both spend it. A typo in the re-typed values leaves
   * the nonce unspent.
   */
  take(presented: Presented, now: number): Taken {
    const grant = this.grants.get(presented.nonce);
    if (!grant) return { ok: false, reasons: [{ code: "nonce_unknown", detail: "이 화면에 발급한 확인 코드가 아닙니다(데몬 재시작 뒤이거나 다른 화면의 코드)" }] };
    if (grant.used) return { ok: false, reasons: [{ code: "nonce_used", detail: "이미 쓴 확인 코드입니다" }] };
    if (grant.superseded) return { ok: false, reasons: [{ code: "nonce_superseded", detail: "같은 승인 후보에 새 확인 코드가 발급되어 이 코드는 무효입니다. 최신 화면에서 승인하세요" }] };
    if (now >= grant.expiresAt) return { ok: false, reasons: [{ code: "nonce_expired", detail: `확인 코드가 ${new Date(grant.expiresAt).toISOString()}에 만료되었습니다` }] };
    if (grant.handle !== presented.handle || grant.approvalId !== presented.approvalId || grant.revision !== presented.revision || grant.payloadHash !== presented.payloadHash) {
      return { ok: false, reasons: [{ code: "nonce_mismatch", detail: "확인 코드가 발급된 승인 후보(revision·payloadHash)와 다릅니다" }] };
    }
    const reasons: NonceRefusal[] = [];
    if (presented.amount !== grant.amount) reasons.push({ code: "amount_mismatch", detail: "다시 입력한 금액이 승인 후보의 정규화 금액과 정확히 같지 않습니다" });
    if (!handleMatches(presented.principalHandle, grant.principalHandle)) reasons.push({ code: "handle_mismatch", detail: "다시 입력한 @handle이 입찰 명의와 정확히 같지 않습니다" });
    if (reasons.length > 0) return { ok: false, reasons };
    grant.used = true;
    return { ok: true, scope: grant };
  }
}
