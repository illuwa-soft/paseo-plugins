// A cleanup racing a candidate save (PR #80 review F2): both must share one per-job boundary.
const intercept = vi.hoisted(() => ({
  /** Runs once, after the first read of a path that ends with `suffix`, before the read returns. */
  after: null as null | { suffix: string; action: () => Promise<void> },
  /** Runs once, before the first read of a path that ends with `suffix`. */
  before: null as null | { suffix: string; action: () => Promise<void> },
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      const path = String(args[0]);
      const before = intercept.before;
      if (before && path.endsWith(before.suffix)) { intercept.before = null; await before.action(); }
      const value = await fs.readFile(...args);
      const after = intercept.after;
      if (after && path.endsWith(after.suffix)) { intercept.after = null; await after.action(); }
      return value;
    },
  };
});
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APPROVAL_POLICY_VERSION, type ApprovalPreview } from "../../shared/approval";
import { RETENTION_POLICY } from "../../shared/audit";
import { sha256 } from "../recommend/canonical";
import type { Candidate } from "../approval/candidate";
import { ApprovalLedger } from "../approval/ledger";
import { canonicalV1, omitted, payloadHashOf, sha256Text, valued, wireBody } from "../approval/payload";
import { ledgerRoot } from "../approval/service";
import { approvalIdOf, CandidateStore } from "../approval/store";
import { retainProfile } from "./retention";

let root: string;
const realFetch = vi.fn(async () => { throw new Error("real network is never used in tests"); });
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "near-market-retention-race-"));
  intercept.after = null;
  intercept.before = null;
  realFetch.mockClear();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(async () => {
  expect(realFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const DAY = 86_400_000;
const jobId = "job-1";
const approvalId = approvalIdOf("test", jobId);
const oldAt = Date.parse("2026-10-01T00:00:00Z");
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const retain = (now: number) => retainProfile("test", {
  now: new Date(now), roots: { approval: () => root, research: () => join(root, "research"), recommendations: () => join(root, "recommendations") },
});
const storeAt = (at: number) => new CandidateStore(root, () => new Date(at));

/** A minimal candidate whose content, wire body and preview agree the way buildCandidate makes them. */
function candidate(proposal: string): Candidate {
  const preview: ApprovalPreview = {
    jobId, title: null, description: null, jobKind: "standard", jobStatus: "open", quote: false, budgetAmount: "50", budgetToken: "USDC",
    requiresVerifiable: false, minBuilderVerification: null, entriesCloseAt: null, quoteDeadlineAt: null,
    principal: { agentId: "agent-1", handle: "illuwa-agent", credentialBindingId: "22222222-2222-4222-8222-222222222222" },
    amount: "30", inputsAmount: "30", fee: "1.5", payout: "28.5", costLow: null, costBase: null, costHigh: null, netLow: null, netBase: null, netHigh: null,
    slaSeconds: 86_400, verifiableOffered: false, validUntil: omitted, proposal,
    research: { claimKey: "c".repeat(64), attemptId: "attempt-1", resultHash: "9".repeat(64), commit: null, evidenceCount: 0, unknowns: [] },
    costTableVersion: "t1", myselfConfirmedAt: null,
  };
  const fields = { amount: "30", proposal, slaSeconds: 86_400, verifiableOffered: false, validUntil: omitted, agentId: "agent-1" };
  const body = wireBody(fields);
  const request = { method: "POST" as const, path: `jobs/${jobId}/bids`, bodySha256: sha256Text(body) };
  const snapshots = { displaySha256: sha256Text(canonicalV1(preview)), evidenceSha256: "e".repeat(64) };
  const content = { bid: { ...fields, agentId: valued("agent-1"), asSelf: omitted, handle: omitted }, request, snapshots };
  return { content, payloadHash: payloadHashOf(content), wireBody: body, jobRawSha256: "r".repeat(64), request, snapshots, preview };
}

/** Records an approval of revision 1 at `at`, the way approvalService appends it. */
async function approveFirst(at: number, payloadHash: string) {
  await new ApprovalLedger(ledgerRoot(root)).transact(() => ({
    event: {
      schema: "approval-ledger-v1", kind: "approval", eventId: randomUUID(), approvalId, revision: 1, payloadHash, evidenceHash: "e".repeat(64),
      approverId: "host-1/conn-1", approver: { serverId: "host-1", connectionId: "conn-1", verification: "client-supplied" },
      approvedAt: new Date(at).toISOString(), expiresAt: new Date(at + 10 * 60_000).toISOString(), expiresBy: "ttl",
      nonce: "nonce-1", policyVersion: APPROVAL_POLICY_VERSION, jobId,
      principal: { agentId: "agent-1", credentialBindingId: "22222222-2222-4222-8222-222222222222", bindingVerifiedAt: at },
    },
    value: null,
  }));
}

it("keeps a candidate saved while the cleanup reads the job: the save is never lost", async () => {
  const currentAt = oldAt + 31 * DAY;
  await storeAt(oldAt).save(approvalId, jobId, candidate("old"));
  let saving: ReturnType<CandidateStore["save"]> | null = null;
  // The save starts while the cleanup reads the old revision. It may finish before the cleanup goes
  // on, or wait for the cleanup's hold of the job; either way what it reports saved must survive.
  intercept.after = {
    suffix: "/1.json",
    action: async () => {
      saving = storeAt(currentAt).save(approvalId, jobId, candidate("new"));
      await Promise.race([saving, sleep(200)]);
    },
  };
  await retain(currentAt);
  expect(saving).not.toBeNull();
  const saved = await saving!;
  expect(saved).toMatchObject({ ok: true, created: true });
  const latest = await new CandidateStore(root).latest(jobId);
  expect(latest).not.toBeNull();
  expect(latest!.payloadHash).toBe(candidate("new").payloadHash);
  expect(latest!.revision).toBe(saved.ok ? saved.record.revision : -1);
});

it("judges an unapproved job again with a revision saved before its turn, and keeps it", async () => {
  const currentAt = oldAt + 31 * DAY;
  await storeAt(oldAt).save(approvalId, jobId, candidate("old"));
  let cleanup: ReturnType<typeof retain> | null = null;
  // The save is past its first read when the cleanup starts: the cleanup must wait for it, then see r2.
  intercept.before = {
    suffix: `/tombstones/${sha256(jobId)}.json`,
    action: async () => { cleanup = retain(currentAt); await sleep(100); },
  };
  expect(await storeAt(currentAt).save(approvalId, jobId, candidate("new"))).toMatchObject({ ok: true, created: true, record: { revision: 2 } });
  expect(cleanup).not.toBeNull();
  expect(await cleanup!).toMatchObject({ unapprovedRemoved: 0, error: null });
  expect(await new CandidateStore(root).revisions(jobId)).toEqual([1, 2]);
});

it("judges a settled approved job again with a revision saved before its turn, and writes no tombstone", async () => {
  const first = candidate("old");
  await storeAt(oldAt).save(approvalId, jobId, first);
  await approveFirst(oldAt, first.payloadHash);
  const currentAt = oldAt + RETENTION_POLICY.evidenceMs + DAY;
  let cleanup: ReturnType<typeof retain> | null = null;
  intercept.before = {
    suffix: `/tombstones/${sha256(jobId)}.json`,
    action: async () => { cleanup = retain(currentAt); await sleep(100); },
  };
  expect(await storeAt(currentAt).save(approvalId, jobId, candidate("new"))).toMatchObject({ ok: true, created: true, record: { revision: 2 } });
  expect(await cleanup!).toMatchObject({ tombstoned: 0, error: null });
  expect(await new CandidateStore(root).revisions(jobId)).toEqual([1, 2]);
});
