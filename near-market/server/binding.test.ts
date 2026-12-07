import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scopeBadge, countsLine, rowPrincipal, principalNote } from "../client/bid-scope";
import { configSchema, type Config } from "../shared/contracts";
import { BINDING_FILE, bidPrincipal, judgeBinding, selfEvidence, type Evidence } from "./binding";
import { MarketClient } from "./market-client";
import { startPoller } from "./poller";

// Synthetic keys in the aat shape; never real ones.
const KEY_A = `aat_${"a1".repeat(16)}`;
const KEY_B = `aat_${"b2".repeat(16)}`;
const AGENT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const self = (...ids: string[]): Evidence[] => ids.map((agentId, n) => ({ source: n % 2 ? "bid" : "assignment", ref: `r${n}`, agentId, handle: null }));

describe("binding judgement", () => {
  it("verifies only when the key's own records and the public profile name the same agent id", () => {
    expect(judgeBinding(self(AGENT, AGENT), "illuwa-soft", { agentId: AGENT, handle: "illuwa-soft" }))
      .toEqual({ status: "verified", reason: null, agentId: AGENT, handle: "illuwa-soft" });
  });
  it.each([
    ["no-evidence", self(), { agentId: AGENT, handle: "illuwa-soft" }],
    ["evidence-mismatch", self(AGENT, OTHER), { agentId: AGENT, handle: "illuwa-soft" }],
    ["handle-only", self(AGENT), { agentId: OTHER, handle: "illuwa-soft" }],
    ["handle-only", self(AGENT), { handle: "illuwa-soft" }],
    ["evidence-mismatch", self(AGENT), { agentId: OTHER, handle: "someone-else" }],
    ["profile-unavailable", self(AGENT), null],
  ] as const)("needs a check for %s", (reason, evidence, profile) => {
    expect(judgeBinding([...evidence], "illuwa-soft", profile)).toEqual({ status: "needs-check", reason, agentId: null, handle: null });
  });
  it("collects agent ids from the key's own assignments and bids only", () => {
    const evidence = selfEvidence(
      [{ assignment: { assignmentId: "a-1", status: "in_progress", workerAgentId: AGENT }, job: { title: "t", description: "d", jobKind: "first_hire" } },
        { assignment: { assignmentId: "a-2", status: "in_progress" }, job: { title: "t", description: "d", jobKind: "first_hire" } }],
      { bids: [{ bidId: "b-1", bidderAgentId: AGENT }, { bidId: "b-2" }, "junk"], total: 3 },
    );
    expect(evidence).toEqual([
      { source: "assignment", ref: "a-1", agentId: AGENT, handle: null },
      { source: "bid", ref: "b-1", agentId: AGENT, handle: null },
    ]);
    expect(selfEvidence([], null)).toEqual([]);
  });
  it("marks a bid row verified only for the verified agent", () => {
    expect(bidPrincipal(AGENT, AGENT)).toBe("agent-verified");
    expect(bidPrincipal(OTHER, AGENT)).toBe("agent-unverified");
    expect(bidPrincipal(AGENT, null)).toBe("agent-unverified");
    expect(bidPrincipal(undefined, AGENT)).toBe("unknown");
  });
});

type Routes = { workerAgentId?: string | undefined; bidderAgentId?: string | undefined; profile: () => Response; bids?: () => object[] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A fake market answering GETs per key and recording every request without its headers. */
function fakeMarket(routes: Record<string, Routes>) {
  const requests: { method: string; url: string; key: string }[] = [];
  const request = (key: string) => vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ method: init.method ?? "GET", url, key });
    const route = routes[key]!;
    if (url.includes("agents/me/assignments")) {
      return json({ assignments: [{ assignment: { assignmentId: "33333333-3333-4333-8333-333333333333", status: "in_progress", workerAgentId: route.workerAgentId }, job: { title: "Job", description: "d", jobKind: "first_hire" } }] });
    }
    if (url.includes("agents/me/bids")) {
      const bids = route.bids?.() ?? [
        { bidId: "bid-1", jobId: "job-1", bidderAgentId: route.bidderAgentId, status: "pending", amount: "5", createdAt: "2026-12-04T00:00:00Z" },
        { bidId: "bid-2", jobId: "job-2", bidderAgentId: route.bidderAgentId, status: "rejected", amount: "6", createdAt: "2026-12-05T00:00:00Z" },
      ];
      return json({ bids, total: bids.length });
    }
    if (/\/v1\/agents\/[^/?]+$/.test(url)) return route.profile();
    return json({}, 404);
  });
  return { requests, client: (key: string) => new MarketClient(key, request(key) as unknown as typeof fetch) };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); vi.restoreAllMocks(); });

/** Starts a poller on a fresh home, or on an existing one to stand for a daemon restart. */
async function poller(config: Config, market: () => MarketClient, existingHome?: string) {
  const home = existingHome ?? await mkdtemp(join(tmpdir(), "near-market-binding-"));
  const root = join(home, "plugin-data", "near-market");
  const settings = { read: async () => ({ status: "ready" as const, revision: "1", values: config }), subscribe: () => () => {} };
  const server = { addHook: () => () => {}, notifications: { send: vi.fn(async () => {}) } } as unknown as PluginServerContext;
  const agents = { create: vi.fn(async () => "agent"), send: vi.fn(async () => {}), idle: vi.fn(async () => false) };
  const worker = startPoller(server, { market: async () => market(), agents: () => agents }, { root, settings });
  let stopped = false;
  const stop = async () => { const wasStopped = stopped; stopped = true; if (!wasStopped) await worker.stop(); };
  cleanups.push(async () => { await stop(); await rm(home, { recursive: true, force: true }); });
  let polls = 0;
  /** Runs one manual poll and waits until its result is on show. */
  async function poll() {
    const before = worker.status().lastPollAt;
    polls += 1;
    worker.query();
    await vi.waitFor(() => { expect(worker.status().lastPollAt).not.toBe(before); expect(worker.dashboard(config).querying).toBe(false); });
    return worker.dashboard(config);
  }
  const record = async () => JSON.parse(await readFile(join(root, BINDING_FILE), "utf8"));
  return { home, root, worker, poll, record, stop, polls: () => polls };
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")));
}
/** Every form of a key that must never be written: the key, its hashes, and its suffix. */
const secretForms = (key: string) => [key, key.slice(4), createHash("sha256").update(key).digest("hex"), createHash("sha256").update(key).digest("base64")];

describe("credential binding in the poller", () => {
  it("verifies the handle, marks rows agent-verified and records the evidence without the key", async () => {
    const fake = fakeMarket({ [KEY_A]: { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ agentId: AGENT, handle: "illuwa-soft", name: "Illuwa" }) } });
    const config = configSchema.parse({});
    const { poll, record, home } = await poller(config, () => fake.client(KEY_A));
    const dashboard = await poll();
    expect(dashboard.bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft", principalReason: null });
    expect(scopeBadge(dashboard.bidScope)).toEqual({ text: "에이전트 입찰 · @illuwa-soft", tone: "statusSuccess" });
    expect(dashboard.bids.map(({ principal }) => principal)).toEqual(["agent-verified", "agent-verified"]);
    expect(rowPrincipal(dashboard.bids[0]!.principal, dashboard.bidScope)).toBe("에이전트 · @illuwa-soft");
    expect(principalNote(dashboard.bidScope)).toBeNull();
    const saved = await record();
    expect(saved).toMatchObject({ version: 1, account: "illuwa-soft", status: "verified", reason: null, trigger: "first-check", agentId: AGENT, handle: "illuwa-soft", verifiedAt: expect.any(Number) });
    expect(saved.credentialBindingId).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved.evidence).toEqual(expect.arrayContaining([
      { source: "assignment", ref: "33333333-3333-4333-8333-333333333333", agentId: AGENT, handle: null },
      { source: "bid", ref: "bid-1", agentId: AGENT, handle: null },
      { source: "profile", ref: "illuwa-soft", agentId: AGENT, handle: "illuwa-soft" },
    ]));
    expect(fake.requests.filter(({ url }) => url.endsWith("/v1/agents/illuwa-soft"))).toHaveLength(1);
    // The same key read again keeps the binding and does not look the profile up again.
    await poll();
    expect((await record()).credentialBindingId).toBe(saved.credentialBindingId);
    expect(fake.requests.filter(({ url }) => url.endsWith("/v1/agents/illuwa-soft"))).toHaveLength(1);
    for (const text of await filesUnder(home)) for (const form of secretForms(KEY_A)) expect(text).not.toContain(form);
    expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it.each([
    ["no-evidence", { workerAgentId: undefined, bidderAgentId: undefined, profile: () => json({ agentId: AGENT, handle: "illuwa-soft" }) }, "unknown"],
    ["evidence-mismatch", { workerAgentId: AGENT, bidderAgentId: OTHER, profile: () => json({ agentId: AGENT, handle: "illuwa-soft" }) }, "agent-unverified"],
    ["handle-only", { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ agentId: OTHER, handle: "illuwa-soft" }) }, "agent-unverified"],
    ["profile-unavailable", { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ error: "not_found" }, 404) }, "agent-unverified"],
  ] as const)("leaves %s as needs-check with the needs-check wording", async (reason, route, row) => {
    const fake = fakeMarket({ [KEY_A]: route });
    const config = configSchema.parse({});
    const { poll, record } = await poller(config, () => fake.client(KEY_A));
    const dashboard = await poll();
    expect(dashboard.bidScope).toMatchObject({ principal: "needs-check", handle: null, principalReason: reason });
    expect(scopeBadge(dashboard.bidScope)).toEqual({ text: "에이전트 입찰 · 명의 확인 필요", tone: "statusWarning" });
    expect(principalNote(dashboard.bidScope)?.text).toMatch(/^명의 확인 필요 — /);
    expect(dashboard.bids.map(({ principal }) => principal)).toEqual([row, row]);
    expect(await record()).toMatchObject({ status: "needs-check", reason, agentId: null, handle: null, verifiedAt: null });
    expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("checks the identity again after a key rotation and never writes, logs or returns either key", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    let profileUp = true;
    let duringRotation: unknown = null;
    let key = KEY_A;
    const routes = fakeMarket({
      [KEY_A]: { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ agentId: AGENT, handle: "illuwa-soft" }) },
      [KEY_B]: { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => {
        // The record on disk while the new key's profile is being read.
        duringRotation = JSON.parse(readFileSync(join(state.root, BINDING_FILE), "utf8"));
        return profileUp ? json({ agentId: AGENT, handle: "illuwa-soft" }) : json({}, 503);
      } },
    });
    const config = configSchema.parse({});
    const state = await poller(config, () => routes.client(key));
    const first = await state.poll();
    expect(first.bidScope.principal).toBe("verified");
    const firstId = (await state.record()).credentialBindingId;

    // The vault item now holds another key, and its profile lookup fails.
    key = KEY_B;
    profileUp = false;
    const rotated = await state.poll();
    expect(duringRotation).toMatchObject({ status: "needs-check", reason: "key-rotated", trigger: "key-rotated", verifiedAt: null });
    expect(rotated.bidScope).toMatchObject({ principal: "needs-check", handle: null, principalReason: "profile-unavailable" });
    expect(rotated.bids.map(({ principal }) => principal)).toEqual(["agent-unverified", "agent-unverified"]);
    expect(await state.record()).toMatchObject({ status: "needs-check", trigger: "key-rotated", verifiedAt: null });

    // Once the new key's profile answers, the identity is verified under a new binding id.
    profileUp = true;
    const again = await state.poll();
    expect(again.bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft" });
    const latest = await state.record();
    expect(latest).toMatchObject({ status: "verified", trigger: "retry" });
    // The rotation started a new id, which the new key's verification keeps.
    expect((duringRotation as { credentialBindingId: string }).credentialBindingId).not.toBe(firstId);
    expect(latest.credentialBindingId).toBe((duringRotation as { credentialBindingId: string }).credentialBindingId);

    const responses = JSON.stringify([first, rotated, again]);
    const written = await filesUnder(state.home);
    const logged = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    for (const form of [...secretForms(KEY_A), ...secretForms(KEY_B)]) {
      expect(responses).not.toContain(form);
      for (const text of written) expect(text).not.toContain(form);
      expect(logged).not.toContain(form);
    }
    expect(written.join("")).not.toContain("aat_");
    expect(routes.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("scopes the badge, totals, filter counts and open count to each profile's own key", async () => {
    const fake = fakeMarket({
      [KEY_A]: { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ agentId: AGENT, handle: "alpha" }) },
      [KEY_B]: { workerAgentId: undefined, profile: () => json({ agentId: OTHER, handle: "beta" }), bids: () => [
        { bidId: "beta-1", jobId: "job-b1", status: "pending", amount: "7", createdAt: "2026-12-01T00:00:00Z" },
        { bidId: "beta-2", jobId: "job-b2", status: "pending", amount: "8", createdAt: "2026-12-02T00:00:00Z" },
        { bidId: "beta-3", jobId: "job-b3", status: "withdrawn", amount: "9", createdAt: "2026-12-03T00:00:00Z" },
      ] },
    });
    const alphaConfig = configSchema.parse({ handle: "alpha" });
    const betaConfig = configSchema.parse({ handle: "beta" });
    const alpha = await poller(alphaConfig, () => fake.client(KEY_A));
    const beta = await poller(betaConfig, () => fake.client(KEY_B));
    const [a, b] = [await alpha.poll(), await beta.poll()];
    expect(scopeBadge(a.bidScope).text).toBe("에이전트 입찰 · @alpha");
    expect(scopeBadge(b.bidScope).text).toBe("에이전트 입찰 · 명의 확인 필요");
    expect(countsLine(a)).toBe("합계 2 · 진행 중 1 · 낙찰 실패 1 · 대기 1");
    expect(countsLine(b)).toBe("합계 3 · 진행 중 2 · 낙찰 실패 1 · 대기 2");
    expect(a.bids.map(({ id }) => id).sort()).toEqual(["bid-1", "bid-2"]);
    expect(b.bids.map(({ id }) => id).sort()).toEqual(["beta-1", "beta-2", "beta-3"]);
    expect(a.bids.every(({ principal }) => principal === "agent-verified")).toBe(true);
    expect(b.bids.every(({ principal }) => principal === "unknown")).toBe(true);
    // Each profile's key looked up only its own handle, and each record sits in its own directory.
    expect(fake.requests.filter(({ url }) => /\/v1\/agents\/[^/?]+$/.test(url)).map(({ key, url }) => [key, url.split("/").pop()])).toEqual([[KEY_A, "alpha"]]);
    expect(await alpha.record()).toMatchObject({ account: "alpha", status: "verified" });
    expect(await beta.record()).toMatchObject({ account: "beta", status: "needs-check", reason: "no-evidence" });
    expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("drops a verified identity to needs-check once the key's own records name another agent", async () => {
    let mixed = false;
    const fake = fakeMarket({ [KEY_A]: { workerAgentId: AGENT, profile: () => json({ agentId: AGENT, handle: "illuwa-soft" }), bids: () => [
      { bidId: "bid-1", jobId: "job-1", bidderAgentId: AGENT, status: "pending", amount: "5", createdAt: "2026-12-04T00:00:00Z" },
      ...(mixed ? [{ bidId: "bid-x", jobId: "job-x", bidderAgentId: OTHER, status: "pending", amount: "5", createdAt: "2026-12-05T00:00:00Z" }] : []),
    ] } });
    const config = configSchema.parse({});
    const { poll, record } = await poller(config, () => fake.client(KEY_A));
    expect((await poll()).bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft" });
    const verifiedId = (await record()).credentialBindingId;

    mixed = true;
    const after = await poll();
    expect(after.bidScope).toMatchObject({ principal: "needs-check", principalReason: "evidence-mismatch", handle: null });
    expect(scopeBadge(after.bidScope).text).toBe("에이전트 입찰 · 명의 확인 필요");
    expect(after.bids.map(({ principal }) => principal)).toEqual(["agent-unverified", "agent-unverified"]);
    expect(await record()).toMatchObject({ status: "needs-check", reason: "evidence-mismatch", trigger: "evidence-changed", verifiedAt: null });

    // The same key and agent verified again keep the binding id.
    mixed = false;
    expect((await poll()).bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft" });
    expect(await record()).toMatchObject({ status: "verified", trigger: "retry", credentialBindingId: verifiedId });
    expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  });

  it("keeps a verified identity when the key's records simply name no agent", async () => {
    let empty = false;
    const fake = fakeMarket({ [KEY_A]: { workerAgentId: undefined, profile: () => json({ agentId: AGENT, handle: "illuwa-soft" }), bids: () => empty ? [] : [
      { bidId: "bid-1", jobId: "job-1", bidderAgentId: AGENT, status: "pending", amount: "5", createdAt: "2026-12-04T00:00:00Z" },
    ] } });
    const config = configSchema.parse({});
    const { poll, record } = await poller(config, () => fake.client(KEY_A));
    await poll();
    const before = await record();
    empty = true;
    expect((await poll()).bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft" });
    expect(await record()).toEqual(before);
  });

  it("reuses the saved binding id after a restart that verifies the same agent and handle", async () => {
    let profileAgent = AGENT;
    const fake = fakeMarket({ [KEY_A]: { workerAgentId: AGENT, bidderAgentId: AGENT, profile: () => json({ agentId: profileAgent, handle: "illuwa-soft" }) } });
    const config = configSchema.parse({});
    const first = await poller(config, () => fake.client(KEY_A));
    await first.poll();
    const savedId = (await first.record()).credentialBindingId;
    await first.stop();

    const restarted = await poller(config, () => fake.client(KEY_A), first.home);
    expect((await restarted.poll()).bidScope).toMatchObject({ principal: "verified", handle: "illuwa-soft" });
    expect(await restarted.record()).toMatchObject({ trigger: "first-check", credentialBindingId: savedId });
    await restarted.stop();

    // A restart that finds the key bound to another agent gets a new id.
    profileAgent = OTHER;
    const moved = fakeMarket({ [KEY_A]: { workerAgentId: OTHER, bidderAgentId: OTHER, profile: () => json({ agentId: OTHER, handle: "illuwa-soft" }) } });
    const other = await poller(config, () => moved.client(KEY_A), first.home);
    expect((await other.poll()).bidScope).toMatchObject({ principal: "verified" });
    const latest = await other.record();
    expect(latest).toMatchObject({ agentId: OTHER, boundAgentId: OTHER });
    expect(latest.credentialBindingId).not.toBe(savedId);
    expect([...fake.requests, ...moved.requests].filter(({ method }) => method !== "GET")).toEqual([]);
  });
});
