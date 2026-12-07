import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalPreview } from "../../shared/approval";
import { sha256 } from "../recommend/canonical";
import type { Candidate } from "./candidate";
import { canonicalV1, omitted, payloadHashOf, sha256Text, valued, wireBody } from "./payload";
import { CandidateStore } from "./store";
import { TombstoneStore, tombstoneTimes } from "./tombstone";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "near-market-approval-store-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const jobId = "job-1";
const directory = () => join(root, "candidates", sha256(jobId));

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

const store = () => new CandidateStore(root);

describe("CandidateStore", () => {
  it("stores the same candidate once when two saves race", async () => {
    const same = candidate("초안");
    const saved = await Promise.all([store().save("approval-1", jobId, same), store().save("approval-1", jobId, same)]);
    expect(await readdir(directory())).toEqual(["1.json"]);
    expect(saved.map((output) => output.ok && output.created).sort()).toEqual([false, true]);
  });

  it("gives two different candidates saved at once their own revisions", async () => {
    await Promise.all([store().save("approval-1", jobId, candidate("초안 A")), store().save("approval-1", jobId, candidate("초안 B"))]);
    expect((await readdir(directory())).sort()).toEqual(["1.json", "2.json"]);
  });

  it("refuses a revision whose wire body no longer matches its bid, and leaves the file", async () => {
    await store().save("approval-1", jobId, candidate("초안"));
    const path = join(directory(), "1.json");
    const record = JSON.parse(await readFile(path, "utf8"));
    // The same JSON with another key order: equal when parsed, but not the bytes the hash bound.
    record.wireBody = JSON.stringify({ proposal: "초안", amount: "30", slaSeconds: 86_400, verifiableOffered: false, agentId: "agent-1" });
    await writeFile(path, JSON.stringify(record));
    await expect(store().read(jobId, 1)).rejects.toThrow("approval_candidate_mismatch");
    expect(await store().save("approval-1", jobId, candidate("다른 초안"))).toEqual({ ok: false, revision: 1 });
    expect(await readdir(directory())).toEqual(["1.json"]);
  });

  it("numbers the next revision after the highest one on disk", async () => {
    await store().save("approval-1", jobId, candidate("초안 A"));
    const first = await readFile(join(directory(), "1.json"), "utf8");
    await writeFile(join(directory(), "3.json"), first.replace('"revision":1', '"revision":3'));
    expect(await store().revisions(jobId)).toEqual([1, 3]);
    const saved = await store().save("approval-1", jobId, candidate("초안 B"));
    expect(saved.ok && saved.record.revision).toBe(4);
  });

  it("numbers a new revision after the last one a tombstone kept, so a removed approval can never match it (#79)", async () => {
    const tombstones = new TombstoneStore(root);
    await tombstones.write(sha256(jobId), {
      schema: "near-market.approval-tombstone.v1", policyVersion: "retention-v1", approvalId: "f".repeat(32), ...tombstoneTimes(Date.parse("2026-01-01T00:00:00.000Z")),
      lastRevision: 3, revisions: [], approvals: [], attempts: [], claimKeys: [],
    });
    const saved = await store().save("approval-1", jobId, candidate("초안"));
    expect(saved).toMatchObject({ ok: true, created: true, record: { revision: 4 } });
    expect(await readdir(directory())).toEqual(["4.json"]);
  });

  it("refuses to number a revision past a tombstone it cannot read, and leaves the tombstone (#79)", async () => {
    const tombstones = new TombstoneStore(root);
    await tombstones.write(sha256(jobId), {
      schema: "near-market.approval-tombstone.v1", policyVersion: "retention-v1", approvalId: "f".repeat(32), ...tombstoneTimes(Date.parse("2026-01-01T00:00:00.000Z")),
      lastRevision: 3, revisions: [], approvals: [], attempts: [], claimKeys: [],
    });
    await writeFile(tombstones.path(sha256(jobId)), "{not json");
    expect(await store().save("approval-1", jobId, candidate("초안"))).toEqual({ ok: false, revision: 0 });
    expect(await readFile(tombstones.path(sha256(jobId)), "utf8")).toBe("{not json");
  });
});
