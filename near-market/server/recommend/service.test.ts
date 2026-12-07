import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configSchema, type Settings } from "../../shared/contracts";
import { RECOMMENDATION_POLICY } from "../../shared/recommendation";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { StateStore } from "../state";
import { workerRoot } from "../poller";
import { recommendationRoot, RunStore } from "./store";
import { startRecommendations, type RecommendationDeps } from "./service";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-reco-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
function settings(enabled = false) {
  const values: Settings = configSchema.parse({ enabled, handle });
  return { read: async () => ({ status: "ready", values }), subscribe: () => () => {} };
}
const page = (from: number, count: number) => ({ body: { jobs: Array.from({ length: count }, (_, n) => job(from + n, n === 0 ? { budgetToken: "USD" } : {})) } });
function deps(market: ReturnType<typeof fakeMarket>): RecommendationDeps & { opened: () => number } {
  let opened = 0;
  return { board: async () => { opened += 1; return new MarketClient(TOKEN, market.request); }, root: recommendationRoot, now: () => new Date(), opened: () => opened };
}

it("writes an immutable run under the temporary PASEO_HOME with no credential in it, and reads it back as recommendations", async () => {
  const market = fakeMarket([page(0, 100), page(100, 20), { body: { jobs: [] } }]);
  const service = startRecommendations(settings(), deps(market));
  try {
    await service.refresh(handle);
    const directory = join(home, "plugin-data", "near-market", "recommendations");
    const [profileDir] = await readdir(directory);
    const [name] = await readdir(join(directory, profileDir!, "runs"));
    const raw = await readFile(join(directory, profileDir!, "runs", name!), "utf8");
    const stored = JSON.parse(raw);
    expect(stored.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(stored.startedAt)).not.toBeNaN();
    expect(Date.parse(stored.finishedAt)).not.toBeNaN();
    expect(stored.pages.map((entry: { url: string; status: number }) => [entry.url, entry.status])).toEqual([
      ["https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=0", 200],
      ["https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=100", 200],
      ["https://market.near.ai/v1/jobs/board?sort=budget&limit=100&offset=200", 200],
    ]);
    expect(stored.pages.every((entry: { sha256: string }) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true);
    expect(stored.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect([stored.policyVersion, stored.gateTableVersion]).toEqual([RECOMMENDATION_POLICY.version, RECOMMENDATION_POLICY.gateTableVersion]);
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toMatch(/authorization|bearer|aat_/i);

    const { profiles } = await service.read();
    const [profile] = profiles;
    expect(profile?.run).toMatchObject({ runId: stored.runId, complete: true, jobs: 120 });
    expect(JSON.stringify(profile?.run)).not.toContain("\"body\"");
    expect(profile?.evaluation?.counts).toEqual({ pass: 0, hold: 118, exclude: 2 });
    expect(JSON.stringify(profiles)).not.toContain(TOKEN);
    expect(market.posts()).toBe(0);
  } finally { service.stop(); }
});

it("keeps one run per raw content: the same board writes nothing, a new board adds a run and leaves the old one as it was", async () => {
  const market = fakeMarket([page(0, 5), { body: { jobs: [] } }, page(0, 5), { body: { jobs: [] } }, page(0, 6), { body: { jobs: [] } }]);
  const service = startRecommendations(settings(), deps(market));
  const store = new RunStore(recommendationRoot(handle));
  try {
    await service.refresh(handle);
    const [first] = await store.list();
    const before = await readFile(join(recommendationRoot(handle), "runs", first!), "utf8");
    await service.refresh(handle);
    expect(await store.list()).toEqual([first]);
    await service.refresh(handle);
    const names = await store.list();
    expect(names).toHaveLength(2);
    expect(await readFile(join(recommendationRoot(handle), "runs", first!), "utf8")).toBe(before);
    expect(market.posts()).toBe(0);
  } finally { service.stop(); }
});

it("keeps the previous run on show when no page could be read", async () => {
  const market = fakeMarket([page(0, 5), { body: { jobs: [] } }, { status: 503, body: "busy" }]);
  const service = startRecommendations(settings(), deps(market));
  try {
    await service.refresh(handle);
    const kept = (await service.read()).profiles[0]?.run?.runId;
    await service.refresh(handle);
    const [profile] = (await service.read()).profiles;
    expect(profile?.run?.runId).toBe(kept);
    expect(profile?.error).toBe("collect-failed");
  } finally { service.stop(); }
});

it("caps stored runs at the policy's count, removing the oldest", async () => {
  const store = new RunStore(join(home, "runs-cap"), 2);
  const base = { schema: "near-market.board-run.v1", caller: "agent-token", complete: true, partialReasons: [], contentHash: "h", policyVersion: "p", gateTableVersion: "g",
    costTableVersion: "c", criteria: null, pages: [] } as const;
  for (const minute of [1, 2, 3]) {
    const at = `2026-12-07T00:0${minute}:00.000Z`;
    await store.save({ ...base, runId: `run-${minute}`, startedAt: at, finishedAt: at, partialReasons: [], pages: [] });
  }
  expect((await store.list()).map((name) => name.slice(-10, -5))).toEqual(["run-2", "run-3"]);
});

it("removes runs older than 30 days but always keeps the newest one", async () => {
  const now = new Date("2026-12-07T00:00:00.000Z");
  const store = new RunStore(join(home, "runs-age"), RECOMMENDATION_POLICY.maxStoredRuns, () => now);
  const base = { schema: "near-market.board-run.v1", caller: "agent-token", complete: true, partialReasons: [], contentHash: "h", policyVersion: "p", gateTableVersion: "g",
    costTableVersion: "c", criteria: null, pages: [] } as const;
  const day = 24 * 60 * 60_000;
  const save = (runId: string, age: number) => {
    const at = new Date(now.getTime() - age).toISOString();
    return store.save({ ...base, runId, startedAt: at, finishedAt: at, partialReasons: [], pages: [] });
  };
  await save("old-a", 40 * day);
  await save("old-b", 31 * day);
  // The only run left is kept even when it is past the age limit.
  expect((await store.list()).map((name) => name.slice(-10, -5))).toEqual(["old-b"]);
  await save("new-1", 29 * day);
  await save("new-2", 0);
  expect((await store.list()).map((name) => name.slice(-10, -5))).toEqual(["new-1", "new-2"]);
});

it("keeps no raw body of a 4xx or 5xx board response in the run file, only its status and allowed error fields", async () => {
  const leak = "internal trace: user row 42";
  for (const status of [429, 500]) {
    const market = fakeMarket([page(0, 5), { status, body: { code: `e${status}`, requestId: `r-${status}`, message: leak } }]);
    const service = startRecommendations(settings(), deps(market));
    const root = recommendationRoot(`${handle}`);
    try {
      await rm(root, { recursive: true, force: true });
      await service.refresh(handle);
      const [name] = await new RunStore(root).list();
      const raw = await readFile(join(root, "runs", name!), "utf8");
      expect(raw).not.toContain(leak);
      expect(raw).not.toContain("message");
      const failed = JSON.parse(raw).pages[1];
      expect(failed).toEqual(expect.objectContaining({ status, body: null, sha256: null, marketError: { code: `e${status}`, requestId: `r-${status}` } }));
      expect(JSON.stringify((await service.read()).profiles)).not.toContain(leak);
      expect(market.posts()).toBe(0);
    } finally { service.stop(); }
  }
});

it("refreshes while assignment processing holds the state lock, without taking or releasing it", async () => {
  const market = fakeMarket([page(0, 5), { body: { jobs: [] } }]);
  const service = startRecommendations(settings(), deps(market));
  const legacy = new StateStore(workerRoot());
  const profileState = new StateStore(join(workerRoot(), "profiles", "x"));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const entered: string[] = [];
  const assignment = Promise.all([legacy, profileState].map((store) => store.locked(async () => { entered.push(store.root); await held; })));
  try {
    await vi.waitFor(() => expect(entered).toHaveLength(2));
    // The refresh must finish while both locks are still held by the assignment side.
    await service.refresh(handle);
    expect(await new RunStore(recommendationRoot(handle)).list()).toHaveLength(1);
    const owners = await Promise.all([legacy, profileState].map((store) => readFile(join(store.root, "state.lock", "owner.json"), "utf8")));
    expect(owners.every((owner) => JSON.parse(owner).pid === process.pid)).toBe(true);
  } finally {
    release();
    await assignment;
    service.stop();
  }
  expect(market.posts()).toBe(0);
});

it("refreshes an enabled profile at start and every 15 minutes, and a disabled one only on request", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // vi.waitFor advances fake time on each check, so this polls on real setImmediate turns instead.
  const until = async (check: () => boolean | Promise<boolean>) => {
    for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
      if (await check()) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("condition not reached");
  };
  const market = fakeMarket([]);
  const enabled = deps(market);
  const service = startRecommendations(settings(true), enabled);
  try {
    await vi.advanceTimersByTimeAsync(0);
    // The next timer starts once the first run is stored.
    await until(async () => { const [profile] = (await service.read()).profiles; return profile?.run != null && !profile.refreshing; });
    expect(enabled.opened()).toBe(1);
    await vi.advanceTimersByTimeAsync(RECOMMENDATION_POLICY.refreshMs - 1);
    expect(enabled.opened()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => enabled.opened() === 2);
  } finally { service.stop(); }
  const disabled = deps(market);
  const idle = startRecommendations(settings(false), disabled);
  try {
    await vi.advanceTimersByTimeAsync(RECOMMENDATION_POLICY.refreshMs * 2);
    expect(disabled.opened()).toBe(0);
    await idle.read({ refresh: true });
    await until(() => disabled.opened() === 1);
  } finally { idle.stop(); }
  expect(market.posts()).toBe(0);
});
