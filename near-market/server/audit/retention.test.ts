import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETENTION_POLICY } from "../../shared/audit";
import { RECOMMENDATION_POLICY } from "../../shared/recommendation";
import { sha256 } from "../recommend/canonical";
import { observedKinds, ObservationStore } from "./observations";
import { retainProfile, startRetention, type RetentionRoots } from "./retention";

let home: string;
const realFetch = vi.fn(async () => { throw new Error("real network is never used in tests"); });
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-retention-"));
  realFetch.mockClear();
  vi.stubGlobal("fetch", realFetch);
});
afterEach(async () => {
  // The cleanup never reaches the network, so nothing could reach market.near.ai.
  expect(realFetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60_000;
const T0 = Date.parse("2026-12-07T01:00:00.000Z");
const iso = (at: number) => new Date(at).toISOString();
const handle = "illuwa-soft";
const roots: RetentionRoots = {
  approval: () => join(home, "approval"),
  research: () => join(home, "research"),
  recommendations: () => join(home, "recommendations"),
};
const retain = (now: number, hooks = {}) => retainProfile(handle, { now: new Date(now), roots, hooks });
const exists = (path: string) => readFile(path).then(() => true, () => false);
const list = (path: string) => readdir(path).catch(() => [] as string[]);
/** Sets a file's modification time, which the cleanup reads for material without a recorded time. */
const age = (path: string, at: number) => utimes(path, new Date(at), new Date(at));

/** A raw stored candidate revision: only the fields the cleanup reads of a job that was never approved. */
async function candidate(jobId: string, revision: number, preparedAt: number | null, claimKey: string | null) {
  const directory = join(roots.approval(handle), "candidates", sha256(jobId));
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${revision}.json`), JSON.stringify({
    revision, ...(preparedAt === null ? {} : { preparedAt: iso(preparedAt) }), preview: { proposal: "초안 본문", research: { claimKey } },
  }));
  return directory;
}

const key = (name: string) => sha256(name);
/** A research claim with its attempt marker, registered result, refusal, returned file and bundle. */
async function claim(name: string, at: number, bundle = key(`bundle-${name}`)) {
  const research = roots.research(handle);
  const claimKey = key(name);
  await mkdir(join(research, "claims"), { recursive: true });
  await writeFile(join(research, "claims", `${claimKey}.json`), JSON.stringify({
    schema: "near-market.research-claim.v1", claimKey, key: { jobId: name, snapshotHash: "s", criteriaHash: "c", scopeHash: "x" }, bundleHash: bundle,
    state: "running", agentId: "agent", cost: { capUSDC: "3", incurredUSDC: "0", reservedUSDC: "3", remainingUSDC: "3" },
    createdAt: iso(at), updatedAt: iso(at), error: null, attemptNumber: 1, attemptId: "a".repeat(32), attemptStartedAt: iso(at), previous: [],
  }));
  await writeFile(join(research, "claims", `${claimKey}.attempt-2.lock`), "{}");
  for (const part of ["registered", "rejections", "results"]) {
    await mkdir(join(research, part, claimKey), { recursive: true });
    await writeFile(join(research, part, claimKey, "file.json"), "{}");
  }
  await mkdir(join(research, "bundles"), { recursive: true });
  await writeFile(join(research, "bundles", `${bundle}.json`), "{}");
  await age(join(research, "bundles", `${bundle}.json`), at);
  return claimKey;
}
const material = async (claimKey: string) => {
  const research = roots.research(handle);
  return {
    claim: await exists(join(research, "claims", `${claimKey}.json`)),
    marker: await exists(join(research, "claims", `${claimKey}.attempt-2.lock`)),
    parts: (await Promise.all(["registered", "rejections", "results"].map((part) => exists(join(research, part, claimKey, "file.json"))))),
  };
};

describe("retention cleanup (#79)", () => {
  it("keeps the policy in shared constants: 30, 90 and 365 days, review every 90", () => {
    expect(RETENTION_POLICY).toMatchObject({ unapprovedMs: 30 * DAY, evidenceMs: 90 * DAY, tombstoneMs: 365 * DAY, reviewEveryMs: 90 * DAY, runMs: RECOMMENDATION_POLICY.maxRunAgeMs, keepNewestRun: true });
  });

  it("removes a candidate that was never approved 30 days after its last revision, not before", async () => {
    const directory = await candidate("job-a", 1, T0, null);
    await candidate("job-a", 2, T0 + DAY, null);
    expect(await retain(T0 + DAY + 30 * DAY - 1)).toMatchObject({ unapprovedRemoved: 0, error: null });
    expect(await list(directory)).toEqual(["1.json", "2.json"]);
    expect(await retain(T0 + DAY + 30 * DAY)).toMatchObject({ unapprovedRemoved: 1, error: null });
    expect(await list(join(roots.approval(handle), "candidates"))).toEqual([]);
  });

  it("takes the ledger lock for one job at a time and lets other writers in between (#87)", async () => {
    await candidate("job-a", 1, T0, null);
    await candidate("job-b", 1, T0, null);
    const lockOwner = join(roots.approval(handle), "ledger", "state.lock", "owner.json");
    const holds: string[] = [];
    const summary = await retain(T0 + 30 * DAY, {
      afterTrash: async () => { holds.push((JSON.parse(await readFile(lockOwner, "utf8")) as { token: string }).token); },
    });
    expect(summary).toMatchObject({ unapprovedRemoved: 2, error: null });
    // Each job was decided under its own hold of the lock: it was released between them.
    expect(holds).toHaveLength(2);
    expect(new Set(holds).size).toBe(2);
    expect(await exists(lockOwner)).toBe(false);
  });

  it("keeps a candidate whose age cannot be told, and the research it refers to", async () => {
    const claimKey = await claim("job-b", T0);
    await candidate("job-b", 1, null, claimKey);
    expect(await retain(T0 + 1000 * DAY)).toMatchObject({ unapprovedRemoved: 0, researchRemoved: 0 });
    expect(await material(claimKey)).toEqual({ claim: true, marker: true, parts: [true, true, true] });
  });

  it("removes research no kept candidate refers to 30 days after its last activity, with all its material", async () => {
    const kept = await claim("kept", T0);
    await candidate("kept", 1, T0 + 100 * DAY, kept);
    const shared = key("bundle-shared");
    const old = await claim("old", T0, shared);
    const young = await claim("young", T0 + 10 * DAY, shared);

    expect(await retain(T0 + 30 * DAY - 1)).toMatchObject({ researchRemoved: 0 });
    expect(await retain(T0 + 30 * DAY)).toMatchObject({ researchRemoved: 1, error: null });
    expect(await material(old)).toEqual({ claim: false, marker: false, parts: [false, false, false] });
    // The bundle another claim still uses stays.
    expect(await exists(join(roots.research(handle), "bundles", `${shared}.json`))).toBe(true);
    expect(await material(kept)).toEqual({ claim: true, marker: true, parts: [true, true, true] });
    expect(await material(young)).toEqual({ claim: true, marker: true, parts: [true, true, true] });

    expect(await retain(T0 + 40 * DAY)).toMatchObject({ researchRemoved: 1 });
    expect(await exists(join(roots.research(handle), "bundles", `${shared}.json`))).toBe(false);
    // The kept candidate's own research is older than 30 days but stays with it.
    expect(await material(kept)).toEqual({ claim: true, marker: true, parts: [true, true, true] });
    expect(await exists(join(roots.research(handle), "bundles", `${key("bundle-kept")}.json`))).toBe(true);
  });

  it("removes a bundle without a claim only once it is 30 days old, since a start may be in progress", async () => {
    const bundles = join(roots.research(handle), "bundles");
    await mkdir(bundles, { recursive: true });
    await writeFile(join(bundles, `${key("orphan")}.json`), "{}");
    await age(join(bundles, `${key("orphan")}.json`), T0);
    expect(await retain(T0 + 30 * DAY - 1)).toMatchObject({ researchRemoved: 0 });
    expect(await list(bundles)).toEqual([`${key("orphan")}.json`]);
    await retain(T0 + 30 * DAY);
    expect(await list(bundles)).toEqual([]);
  });

  it("finishes an interrupted research removal on a later pass, once what is left is 30 days old", async () => {
    const claimKey = await claim("crash", T0);
    const research = roots.research(handle);
    const summary = await retain(T0 + 30 * DAY, { afterClaim: async () => { throw new Error("crash"); } });
    expect(summary.error).toBe("retention_failed");
    expect(await material(claimKey)).toEqual({ claim: false, marker: true, parts: [true, true, true] });

    const now = T0 + 60 * DAY;
    for (const part of ["registered", "rejections", "results"]) await age(join(research, part, claimKey), now - 10 * DAY);
    await age(join(research, "claims", `${claimKey}.attempt-2.lock`), now - 10 * DAY);
    await retain(now);
    expect(await material(claimKey)).toEqual({ claim: false, marker: true, parts: [true, true, true] });

    await retain(now + 20 * DAY);
    expect(await material(claimKey)).toEqual({ claim: false, marker: false, parts: [false, false, false] });
  });

  it("leaves a damaged claim and every bundle as they are", async () => {
    const claims = join(roots.research(handle), "claims");
    await mkdir(claims, { recursive: true });
    await writeFile(join(claims, `${key("bad")}.json`), "{not json");
    await claim("old", T0);
    const summary = await retain(T0 + 100 * DAY);
    expect(summary).toMatchObject({ researchRemoved: 1, skipped: ["claim_unreadable"] });
    expect(await readFile(join(claims, `${key("bad")}.json`), "utf8")).toBe("{not json");
    expect(await exists(join(roots.research(handle), "bundles", `${key("bundle-old")}.json`))).toBe(true);
  });

  it("deletes what an interrupted pass had moved aside, and staged tombstones it never placed", async () => {
    const trash = join(roots.approval(handle), "candidates", ".trash-1");
    await mkdir(trash, { recursive: true });
    await writeFile(join(trash, "1.json"), "{}");
    const tombstones = join(roots.approval(handle), "tombstones");
    await mkdir(tombstones, { recursive: true });
    await writeFile(join(tombstones, ".tombstone-x.tmp"), "{}");
    await retain(T0);
    expect(await list(join(roots.approval(handle), "candidates"))).toEqual([]);
    expect(await list(tombstones)).toEqual([]);
  });

  it("removes recommendation runs older than 30 days but always keeps the newest", async () => {
    const runs = join(roots.recommendations(handle), "runs");
    await mkdir(runs, { recursive: true });
    const name = (at: number, id: string) => `${iso(at).replace(/[:.]/g, "-")}-${id}.json`;
    for (const [at, id] of [[T0, "a"], [T0 + DAY, "b"]] as const) await writeFile(join(runs, name(at, id)), "{}");
    expect(await retain(T0 + 31 * DAY)).toMatchObject({ runsRemoved: 1 });
    expect(await list(runs)).toEqual([name(T0 + DAY, "b")]);
    expect(await retain(T0 + 1000 * DAY)).toMatchObject({ runsRemoved: 0 });
    expect(await list(runs)).toEqual([name(T0 + DAY, "b")]);
  });

  it("runs for every profile on a schedule, keeps the last summary, and stops cleanly", async () => {
    await candidate("job-s", 1, T0, null);
    const retention = startRetention({ handles: () => [handle], now: () => new Date(T0 + 31 * DAY), roots, firstRunDelayMs: 60_000 });
    expect(retention.last(handle)).toBeNull();
    await retention.runNow();
    expect(retention.last(handle)).toMatchObject({ policyVersion: RETENTION_POLICY.version, unapprovedRemoved: 1 });
    await retention.stop();
    expect(retention.last("nobody")).toBeNull();
  });
});

describe("observation counts (#79)", () => {
  it("counts stale approvals, failures and missing safeguards from RPC answers", () => {
    expect(observedKinds({ status: "blocked_capability", missing: [], bundleHash: "b", claimKey: "c", cost: { capUSDC: "0", incurredUSDC: "0", reservedUSDC: "0", remainingUSDC: "0" } })).toEqual(["capabilityBlocked"]);
    expect(observedKinds({ status: "refused", reasons: [{ code: "approval_stale", detail: "" }, { code: "payload_changed", detail: "" }] })).toEqual(["stale"]);
    expect(observedKinds({ status: "refused", reasons: [{ code: "bids_unavailable", detail: "" }] })).toEqual(["error"]);
    expect(observedKinds({ status: "refused", reasons: [{ code: "revision_stale", detail: "" }, { code: "ledger_corrupt", detail: "" }] as never, nonceConsumed: false })).toEqual(["error", "stale"]);
    expect(observedKinds({ status: "refused", reasons: [{ code: "duplicate_bid", detail: "" }] })).toEqual([]);
    expect(observedKinds({ status: "writes_disabled", reason: "default_off" })).toEqual([]);
    expect(observedKinds({ status: "unknown-profile" })).toEqual([]);
  });

  it("serializes concurrent updates and reads a damaged file as none", async () => {
    const store = new ObservationStore(join(home, "audit"), () => new Date(T0));
    await Promise.all(Array.from({ length: 10 }, () => store.add(["stale"])));
    await store.add(["error", "capabilityBlocked"]);
    expect(await store.read()).toEqual({ schema: "near-market.observations.v1", since: iso(T0), updatedAt: iso(T0), counts: { error: 1, stale: 10, capabilityBlocked: 1 } });
    expect((await list(join(home, "audit"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await writeFile(join(home, "audit", "observations.json"), "{broken");
    expect(await store.read()).toBeNull();
  });
});
