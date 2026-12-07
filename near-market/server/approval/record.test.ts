import { describe, expect, it } from "vitest";
import { APPROVAL_POLICY_VERSION } from "../../shared/approval";
import type { BindingRecord } from "../binding";
import type { ApprovalEvent, ConsumeEvent } from "./ledger";
import { consumerOf, evaluate, expiryOf, latestOf } from "./record";

const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const MINUTE = 60_000;
const standard = { quote: false, entriesCloseAt: at(60 * MINUTE), quoteDeadlineAt: null, validUntil: { state: "omitted" as const } };
const quote = { quote: true, entriesCloseAt: at(60 * MINUTE), quoteDeadlineAt: null, validUntil: { state: "value" as const, value: at(30 * MINUTE) } };

describe("expiryOf", () => {
  it("expires at the earliest of approvedAt + 10 minutes, entries close and a quote's validUntil", () => {
    expect(expiryOf(new Date(T0), standard)).toEqual({ ok: true, expiresAt: new Date(T0 + 10 * MINUTE), by: "ttl" });
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: at(4 * MINUTE) })).toEqual({ ok: true, expiresAt: new Date(T0 + 4 * MINUTE), by: "entries_close" });
    expect(expiryOf(new Date(T0), { ...quote, validUntil: { state: "value", value: at(3 * MINUTE) } }))
      .toEqual({ ok: true, expiresAt: new Date(T0 + 3 * MINUTE), by: "quote_valid_until" });
    expect(expiryOf(new Date(T0), { ...quote, quoteDeadlineAt: at(2 * MINUTE) })).toEqual({ ok: true, expiresAt: new Date(T0 + 2 * MINUTE), by: "quote_deadline" });
    // An explicit offset is an absolute time too.
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: "2026-12-07T10:05:00+09:00" })).toEqual({ ok: true, expiresAt: new Date(T0 + 5 * MINUTE), by: "entries_close" });
  });

  it("refuses when a time cannot be determined or a bound has passed", () => {
    expect(expiryOf(new Date(Number.NaN), standard)).toMatchObject({ ok: false, code: "clock_unknown" });
    // A job that states no entries close has no such bound: the 10 minutes apply.
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: null })).toEqual({ ok: true, expiresAt: new Date(T0 + 10 * MINUTE), by: "ttl" });
    expect(expiryOf(new Date(T0), { ...quote, entriesCloseAt: null })).toEqual({ ok: true, expiresAt: new Date(T0 + 10 * MINUTE), by: "ttl" });
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: "2026-12-07T01:30:00" })).toMatchObject({ ok: false, code: "deadline_unknown" });
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: "내일" })).toMatchObject({ ok: false, code: "deadline_unknown" });
    expect(expiryOf(new Date(T0), { ...quote, validUntil: { state: "omitted" } })).toMatchObject({ ok: false, code: "deadline_unknown" });
    expect(expiryOf(new Date(T0), { ...quote, quoteDeadlineAt: "곧" })).toMatchObject({ ok: false, code: "deadline_unknown" });
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: at(0) })).toMatchObject({ ok: false, code: "deadline_passed" });
    expect(expiryOf(new Date(T0), { ...standard, entriesCloseAt: at(-MINUTE) })).toMatchObject({ ok: false, code: "deadline_passed" });
    expect(expiryOf(new Date(T0), { ...quote, quoteDeadlineAt: at(-MINUTE) })).toMatchObject({ ok: false, code: "deadline_passed" });
    expect(expiryOf(new Date(T0), { ...quote, validUntil: { state: "value", value: at(0) } })).toMatchObject({ ok: false, code: "deadline_passed" });
  });
});

const binding: BindingRecord = {
  version: 1, account: "illuwa-soft", credentialBindingId: "22222222-2222-4222-8222-222222222222", status: "verified", reason: null, trigger: "first-check",
  agentId: "agent-1", handle: "illuwa-agent", evidence: [], verifiedAt: T0 - MINUTE, checkedAt: T0 - MINUTE, boundAgentId: "agent-1", boundHandle: "illuwa-agent",
};
const event: ApprovalEvent = {
  schema: "approval-ledger-v1", kind: "approval", eventId: "33333333-3333-4333-8333-333333333333", approvalId: "f".repeat(32), revision: 2,
  payloadHash: "a".repeat(64), evidenceHash: "e".repeat(64), approverId: "host-1/conn-1",
  approver: { serverId: "host-1", connectionId: "conn-1", verification: "client-supplied" },
  approvedAt: at(0), expiresAt: at(10 * MINUTE), expiresBy: "ttl", nonce: "n1", policyVersion: APPROVAL_POLICY_VERSION, jobId: "job-1",
  principal: { agentId: "agent-1", credentialBindingId: binding.credentialBindingId, bindingVerifiedAt: binding.verifiedAt },
};
const latest = { revision: 2, payloadHash: "a".repeat(64) };

describe("evaluate", () => {
  it("is approved until expiresAt and expired from then on", () => {
    expect(evaluate(event, { latest, binding, now: new Date(T0 + MINUTE) })).toMatchObject({ state: "approved", staleReasons: [], approverId: "host-1/conn-1" });
    expect(evaluate(event, { latest, binding, now: new Date(T0 + 10 * MINUTE) })).toMatchObject({ state: "expired", staleReasons: [] });
  });

  it("is stale for a new revision or payload, a damaged store, an identity change and a policy change", () => {
    const now = new Date(T0 + MINUTE);
    const stale = (patch: Partial<Parameters<typeof evaluate>[1]>, changed: ApprovalEvent = event) => evaluate(changed, { latest, binding, now, ...patch });
    expect(stale({ latest: { revision: 3, payloadHash: "b".repeat(64) } })).toMatchObject({ state: "stale", staleReasons: ["revision_changed"] });
    expect(stale({ latest: { revision: 2, payloadHash: "b".repeat(64) } })).toMatchObject({ state: "stale", staleReasons: ["revision_changed"] });
    expect(stale({ latest: null })).toMatchObject({ state: "stale", staleReasons: ["revision_changed"] });
    expect(stale({ latest: "corrupt" })).toMatchObject({ state: "stale", staleReasons: ["candidate_store_corrupt"] });
    expect(stale({ binding: { ...binding, status: "needs-check", reason: "key-rotated", agentId: null, handle: null } })).toMatchObject({ staleReasons: ["identity_not_verified"] });
    expect(stale({ binding: null })).toMatchObject({ staleReasons: ["identity_not_verified"] });
    // A key rotation gives a new credentialBindingId; a re-check after a needs-check gives a new verifiedAt.
    expect(stale({ binding: { ...binding, credentialBindingId: "44444444-4444-4444-8444-444444444444" } })).toMatchObject({ staleReasons: ["credential_changed"] });
    expect(stale({ binding: { ...binding, verifiedAt: T0 } })).toMatchObject({ staleReasons: ["credential_changed"] });
    expect(stale({}, { ...event, policyVersion: "approved-bid-v0+approval-record-v1" })).toMatchObject({ staleReasons: ["policy_changed"] });
    expect(stale({ now: new Date(Number.NaN) })).toMatchObject({ state: "stale", staleReasons: ["clock_unknown"] });
    // Stale wins over expired: a stale approval is never shown as merely expired.
    expect(stale({ latest: null, now: new Date(T0 + 20 * MINUTE) })).toMatchObject({ state: "stale" });
  });

  it("is consumed for good once a submission attempt used the event, ahead of stale and expired", () => {
    const now = new Date(T0 + MINUTE);
    expect(evaluate(event, { latest, binding, now, consumedBy: "attempt-1" })).toMatchObject({ state: "consumed", attemptId: "attempt-1" });
    expect(evaluate(event, { latest: null, binding, now: new Date(T0 + 20 * MINUTE), consumedBy: "attempt-1" })).toMatchObject({ state: "consumed" });
    expect(evaluate(event, { latest, binding, now, consumedBy: null })).not.toHaveProperty("attemptId");
    const consume: ConsumeEvent = {
      schema: "bid-attempt-v1", kind: "consume", eventId: "66666666-6666-4666-8666-666666666666", approvalEventId: event.eventId, approvalId: event.approvalId,
      revision: 2, payloadHash: "a".repeat(64), jobId: "job-1", attemptId: "77777777-7777-4777-8777-777777777777",
      principal: { agentId: "agent-1", credentialBindingId: binding.credentialBindingId }, at: at(MINUTE), state: "submitting",
      request: { method: "POST", url: "https://market.near.ai/v1/jobs/job-1/bids", contentType: "application/json", bodySha256: "b".repeat(64) },
    };
    expect(consumerOf([event, consume], event.eventId)).toBe(consume.attemptId);
    expect(consumerOf([event], event.eventId)).toBeNull();
    // A consume event is not an approval: the latest approval stays the approval event.
    expect(latestOf([event, consume], event.approvalId)).toBe(event);
  });

  it("takes the latest event of an approvalId", () => {
    const second = { ...event, eventId: "55555555-5555-4555-8555-555555555555", revision: 3 };
    expect(latestOf([event, { ...event, approvalId: "0".repeat(32) }, second, { ...event, approvalId: "0".repeat(32) }], event.approvalId)).toBe(second);
    expect(latestOf([], event.approvalId)).toBeNull();
  });
});
