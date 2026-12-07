import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVAL_POLICY_VERSION } from "../../shared/approval";
import { ApprovalLedger, LedgerCorrupt, LEDGER_FILE, type ApprovalEvent } from "./ledger";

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
const append = (ledger: ApprovalLedger, value: ApprovalEvent) => ledger.transact(() => ({ event: value, value: null }));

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

  it("serializes concurrent appends without losing one", async () => {
    await Promise.all([1, 2, 3, 4, 5].map((index) => append(new ApprovalLedger(root), event(index))));
    expect((await new ApprovalLedger(root).read()).map((value) => value.revision).sort()).toEqual([1, 2, 3, 4, 5]);
  });
});
