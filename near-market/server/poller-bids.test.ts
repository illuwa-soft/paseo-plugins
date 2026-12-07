import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema, type Config } from "../shared/contracts";
import type { Host } from "./agent";
import { MarketClient, VaultLocked, type Market } from "./market-client";
import { startPoller, type PollerDeps } from "./poller";

const id = "33333333-3333-4333-8333-333333333333";
const listing = (status: string) => ({ assignments: [{
  assignment: { assignmentId: id, status, submittedAt: status === "submitted" ? "2026-12-05T00:00:00Z" : null },
  job: { title: "Assigned job", description: "brief", jobKind: "first_hire" },
}] });
const bidPage = { bids: [{ bidId: "bid-1", jobId: "job-1", bidderAgentId: "agent-1", status: "pending", amount: "5", createdAt: "2026-12-04T00:00:00Z" }], total: 1 };

/** A fake market that answers GETs from the queued responses and records every request. */
function fakeMarket(routes: { assignments: () => Response; bids: () => Response }) {
  const requests: { method: string; url: string }[] = [];
  const request = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ method: init.method ?? "GET", url });
    if (url.includes("agents/me/assignments")) return routes.assignments();
    if (url.includes("agents/me/bids")) return routes.bids();
    return new Response("{}", { status: 404 });
  });
  return { requests, market: () => new MarketClient("aat_test", request as unknown as typeof fetch) };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function scenario(config: Config, market: PollerDeps["market"], root?: string) {
  const home = root ?? await mkdtemp(join(tmpdir(), "near-market-bids-"));
  const settings = { read: async () => ({ status: "ready" as const, revision: "1", values: config }), subscribe: () => () => {} };
  const server = { addHook: () => () => {}, notifications: { send: vi.fn(async () => {}) } } as unknown as PluginServerContext;
  const agents = { create: vi.fn(async () => "new-agent"), send: vi.fn(async () => {}), idle: vi.fn(async () => false) };
  const poller = startPoller(server, { market, agents: () => agents }, { root: home, settings });
  cleanups.push(async () => { await poller.stop(); if (!root) await rm(home, { recursive: true, force: true }); });
  return { home, poller, agents };
}

it("keeps the last bid list and its time as stale after a 5xx while the same poll still processes assignments", async () => {
  let assignmentStatus = "in_progress";
  let bidStatus = 200;
  const fake = fakeMarket({
    assignments: () => json(listing(assignmentStatus)),
    bids: () => bidStatus === 200 ? json(bidPage) : json({ error: "down" }, bidStatus),
  });
  const config = configSchema.parse({ enabled: true, model: "test-model" });
  const home = await mkdtemp(join(tmpdir(), "near-market-bids-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "state.json"), JSON.stringify({ version: 1, account: config.handle, rows: { [id]: { phase: "active", agentId: "existing-agent", attempts: 0, nextAttemptAt: 0 } } }));
  const { poller } = await scenario(config, async () => fake.market(), home);
  poller.remember({} as Host);
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope).toMatchObject({ result: "ok", stale: false }));
  const first = poller.dashboard(config);
  expect(first.bids.map(({ id: bidId, principal }) => [bidId, principal])).toEqual([["bid-1", "agent-unverified"]]);
  const succeededAt = first.bidScope.lastSuccessAt;
  expect(succeededAt).toEqual(expect.any(Number));

  // The market now reports the assignment as submitted, and the bid list answers 503.
  assignmentStatus = "submitted";
  bidStatus = 503;
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope).toMatchObject({ result: "unavailable", stale: true }));
  const after = poller.dashboard(config);
  expect(after).toMatchObject({ phase: "polling", connection: "connected", openBids: 1, bids: [{ id: "bid-1" }] });
  // The kept list is not read with the key in this poll, so it is no evidence of identity.
  expect(after.bidScope).toEqual({ scope: "agent", principal: "needs-check", handle: null, principalReason: "no-evidence", result: "unavailable", key: "ready", lastSuccessAt: succeededAt, stale: true });
  // The same poll still moved the assignment forward from the new listing.
  const state = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
  expect(state.rows[id]).toMatchObject({ phase: "submitted", marketSubmittedAt: "2026-12-05T00:00:00Z" });
  // The last good list survives on disk with its time, so a restart still shows it as stale.
  const saved = JSON.parse(await readFile(join(home, "bids.json"), "utf8"));
  expect(saved).toMatchObject({ account: config.handle, at: succeededAt, bids: bidPage });
  expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

it("shows the saved list as stale after a restart whose first bid read fails", async () => {
  const fake = fakeMarket({ assignments: () => json({ assignments: [] }), bids: () => { throw new TypeError("fetch failed"); } });
  const config = configSchema.parse({});
  const home = await mkdtemp(join(tmpdir(), "near-market-bids-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "bids.json"), JSON.stringify({ version: 1, account: config.handle, at: 1_700_000_000_000, bids: bidPage }));
  const { poller } = await scenario(config, async () => fake.market(), home);
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.result).toBe("unavailable"));
  expect(poller.dashboard(config)).toMatchObject({ bids: [{ id: "bid-1" }], openBids: 1, bidScope: { stale: true, lastSuccessAt: 1_700_000_000_000 } });
  expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

it("ignores a saved list that belongs to another account", async () => {
  const fake = fakeMarket({ assignments: () => json({ assignments: [] }), bids: () => json({}, 502) });
  const config = configSchema.parse({});
  const home = await mkdtemp(join(tmpdir(), "near-market-bids-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, "bids.json"), JSON.stringify({ version: 1, account: "someone-else", at: 1, bids: bidPage }));
  const { poller } = await scenario(config, async () => fake.market(), home);
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.result).toBe("unavailable"));
  expect(poller.dashboard(config)).toMatchObject({ bids: [], openBids: null, bidScope: { stale: false, lastSuccessAt: null } });
});

it.each([401, 403])("reports a %i bid read as auth-failed without failing the poll", async (code) => {
  const fake = fakeMarket({ assignments: () => json({ assignments: [] }), bids: () => json({ error: "forbidden" }, code) });
  const config = configSchema.parse({});
  const { poller } = await scenario(config, async () => fake.market());
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.result).toBe("auth-failed"));
  expect(poller.dashboard(config)).toMatchObject({ connection: "connected", openBids: null, bids: [], bidScope: { key: "ready", stale: false } });
  expect(poller.status().phase).not.toBe("poll-failed");
  expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

it.each([
  ["missing", new Error("vault_item_unavailable")],
  ["locked", new VaultLocked()],
] as const)("reports a %s key as not connected rather than as a failed bid read", async (key, error) => {
  const market = vi.fn<PollerDeps["market"]>(async () => { throw error; });
  const config = configSchema.parse({});
  const { poller } = await scenario(config, market);
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.key).toBe(key));
  expect(poller.dashboard(config)).toMatchObject({ openBids: null, bids: [], bidScope: { result: null, stale: false } });
});

it("keeps the counted list after the key later becomes unreadable", async () => {
  let readable = true;
  const fake = fakeMarket({ assignments: () => json({ assignments: [] }), bids: () => json(bidPage) });
  const market = vi.fn<PollerDeps["market"]>(async () => { if (!readable) throw new VaultLocked(); return fake.market() as Market; });
  const config = configSchema.parse({});
  const { poller } = await scenario(config, market);
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.result).toBe("ok"));
  readable = false;
  poller.query();
  await vi.waitFor(() => expect(poller.dashboard(config).bidScope.key).toBe("locked"));
  expect(poller.dashboard(config)).toMatchObject({ bids: [{ id: "bid-1" }], bidScope: { stale: true, result: null } });
  expect(fake.requests.filter(({ method }) => method !== "GET")).toEqual([]);
});
