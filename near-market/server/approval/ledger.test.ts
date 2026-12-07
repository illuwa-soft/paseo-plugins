import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVAL_POLICY_VERSION } from "../../shared/approval";
import { ApprovalLedger, LedgerCorrupt, LEDGER_FILE, type ApprovalEvent, type ConsumeEvent, type LedgerEvent, type OutcomeEvent } from "./ledger";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "near-market-ledger-")); });
afterEach(async () => {
  await chmod(root, 0o700).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

const event = (index: number): ApprovalEvent => ({
  schema: "approval-ledger-v1", kind: "approval", eventId: `33333333-3333-4333-8333-${String(index).padStart(12, "0")}`, approvalId: "f".repeat(32), revision: index,
  payloadHash: "a".repeat(64), evidenceHash: "e".repeat(64), approverId: "host-1/conn-1",
  approver: { serverId: "host-1", connectionId: "conn-1", verification: "client-supplied" },
  approvedAt: "2026-12-07T01:00:00.000Z", expiresAt: "2026-12-07T01:10:00.000Z", expiresBy: "ttl", nonce: `nonce-${index}`,
  policyVersion: APPROVAL_POLICY_VERSION, jobId: "job-1",
  principal: { agentId: "agent-1", credentialBindingId: "22222222-2222-4222-8222-222222222222", bindingVerifiedAt: 1 },
});
const append = (ledger: ApprovalLedger, value: LedgerEvent) => ledger.transact(() => ({ event: value, value: null }));
const consume: ConsumeEvent = {
  schema: "bid-attempt-v1", kind: "consume", eventId: "66666666-6666-4666-8666-666666666666", approvalEventId: event(1).eventId, approvalId: "f".repeat(32),
  revision: 1, payloadHash: "a".repeat(64), jobId: "job-1", attemptId: "77777777-7777-4777-8777-777777777777",
  principal: { agentId: "agent-1", credentialBindingId: "22222222-2222-4222-8222-222222222222" }, at: "2026-12-07T01:01:00.000Z", state: "submitting",
  request: { method: "POST", url: "https://market.near.ai/v1/jobs/job-1/bids", contentType: "application/json", bodySha256: "b".repeat(64) },
};
const outcome: OutcomeEvent = {
  schema: "bid-attempt-v1", kind: "outcome", eventId: "88888888-8888-4888-8888-888888888888", attemptId: consume.attemptId, at: "2026-12-07T01:01:01.000Z",
  state: "rejected", basis: "response", httpStatus: 400, marketError: { code: "invalid_amount", requestId: "req-1" }, bidId: null, comparisons: [], reconcile: null,
};

describe("ApprovalLedger", () => {
  it("appends one JSON line per event and keeps every earlier byte", async () => {
    const ledger = new ApprovalLedger(root);
    expect(await ledger.read()).toEqual([]);
    await append(ledger, event(1));
    const first = await readFile(join(root, LEDGER_FILE), "utf8");
    await append(ledger, event(2));
    const second = await readFile(join(root, LEDGER_FILE), "utf8");
    expect(second.startsWith(first)).toBe(true);
    expect(second.split("\n")).toHaveLength(3);
    expect(await new ApprovalLedger(root).read()).toEqual([event(1), event(2)]);
    // A decision to append nothing writes nothing.
    await ledger.transact(() => ({ event: null, value: null }));
    expect(await readFile(join(root, LEDGER_FILE), "utf8")).toBe(second);
    expect((await readdir(root)).sort()).toEqual([LEDGER_FILE]);
  });

  it("keeps the earlier records when a write fails before or during the commit", async () => {
    await append(new ApprovalLedger(root), event(1));
    const before = await readFile(join(root, LEDGER_FILE), "utf8");
    const failing = new ApprovalLedger(root, { async beforeCommit() { throw new Error("injected"); } });
    await expect(append(failing, event(2))).rejects.toThrow("injected");
    expect(await readFile(join(root, LEDGER_FILE), "utf8")).toBe(before);
    // The staged file and the lock are cleaned up.
    expect((await readdir(root)).sort()).toEqual([LEDGER_FILE]);

    await chmod(root, 0o500);
    await expect(append(new ApprovalLedger(root), event(2))).rejects.toThrow();
    await chmod(root, 0o700);
    expect(await readFile(join(root, LEDGER_FILE), "utf8")).toBe(before);
    expect(await new ApprovalLedger(root).read()).toEqual([event(1)]);
  });

  it("refuses to append after a damaged line, and keeps the file as it is", async () => {
    await append(new ApprovalLedger(root), event(1));
    const path = join(root, LEDGER_FILE);
    for (const damaged of [`${await readFile(path, "utf8")}{"schema":"approval-ledger-v1"`, `${await readFile(path, "utf8")}not json\n`]) {
      await writeFile(path, damaged);
      await expect(new ApprovalLedger(root).read()).rejects.toBeInstanceOf(LedgerCorrupt);
      await expect(append(new ApprovalLedger(root), event(2))).rejects.toBeInstanceOf(LedgerCorrupt);
      expect(await readFile(path, "utf8")).toBe(damaged);
    }
  });

  it("refuses an event carrying any field the schema does not name", async () => {
    const ledger = new ApprovalLedger(root);
    const withHeader = { ...event(1), authorization: "Bearer x" } as unknown as ApprovalEvent;
    await expect(append(ledger, withHeader)).rejects.toThrow();
    const nested = { ...event(1), approver: { ...event(1).approver, cookie: "c" } } as unknown as ApprovalEvent;
    await expect(append(ledger, nested)).rejects.toThrow();
    // Display text is never stored, so rewording it cannot turn stored lines into corrupt ones.
    const noted = { ...event(1), approver: { ...event(1).approver, note: "표시 문구" } } as unknown as ApprovalEvent;
    await expect(append(ledger, noted)).rejects.toThrow();
    expect(await ledger.read()).toEqual([]);
  });

  it("holds bid-attempt events beside approvals, strictly: no header, body or extra error field", async () => {
    const ledger = new ApprovalLedger(root);
    await append(ledger, event(1));
    await append(ledger, consume);
    await append(ledger, outcome);
    expect(await new ApprovalLedger(root).read()).toEqual([event(1), consume, outcome]);
    const rejected: unknown[] = [
      { ...consume, request: { ...consume.request, headers: { Authorization: "Bearer x" } } },
      { ...consume, body: "{}" },
      { ...consume, request: { ...consume.request, contentType: "text/plain" } },
      { ...outcome, marketError: { code: "x", requestId: null, message: "raw body" } },
      { ...outcome, state: "submitting" },
      { ...outcome, bidId: "b".repeat(257) },
      { ...outcome, bidId: "bid 1" },
    ];
    for (const value of rejected) await expect(append(ledger, value as LedgerEvent)).rejects.toThrow();
    expect(await ledger.read()).toHaveLength(3);
  });

  it("leaves the ledger readable with the new line when the directory sync after the rename fails", async () => {
    const ledger = new ApprovalLedger(root, { async afterRename() { throw new Error("injected dir sync"); } });
    await expect(append(ledger, event(1))).rejects.toThrow("injected dir sync");
    expect(await new ApprovalLedger(root).read()).toEqual([event(1)]);
  });

  it("lets an async decision run under the lock and append nothing when it declines", async () => {
    const ledger = new ApprovalLedger(root);
    await append(ledger, event(1));
    expect(await ledger.transact(async (events) => { await Promise.resolve(); return { event: null, value: events.length }; })).toBe(1);
    expect(await ledger.read()).toHaveLength(1);
  });

  it("serializes concurrent appends without losing one", async () => {
    await Promise.all([1, 2, 3, 4, 5].map((index) => append(new ApprovalLedger(root), event(index))));
    expect((await new ApprovalLedger(root).read()).map((value) => value.kind === "approval" ? value.revision : 0).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
