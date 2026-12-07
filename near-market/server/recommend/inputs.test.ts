import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configSchema, type Settings } from "../../shared/contracts";
import { economicsSchema, saveInputs, type JobInputsEdit } from "../../shared/economics";
import { fakeMarket, job, TOKEN } from "../fixtures/fake-market";
import { MarketClient } from "../market-client";
import { InputStore } from "./inputs";
import { recommendationRoot, RunStore } from "./store";
import { startRecommendations, type RecommendationDeps } from "./service";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "near-market-inputs-"));
  vi.stubEnv("PASEO_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const handle = "illuwa-soft";
const profileSettings = () => {
  const values: Settings = configSchema.parse({ enabled: false, handle });
  return { read: async () => ({ status: "ready", values }), subscribe: () => () => {} };
};
const economicsValues = (patch: Record<string, unknown> = {}) => economicsSchema.parse({
  hourlyRate: "5", costTableVersion: "ops-1", availableHours: "8", containerLimit: "10",
  rates: [{ id: "tok", kind: "token", price: "1" }, { id: "box", kind: "container", price: "1" }], ...patch,
});
function deps(market: ReturnType<typeof fakeMarket>, economics = { current: economicsValues() }, tick = false): RecommendationDeps {
  let at = Date.parse("2026-12-07T00:00:00.000Z");
  // A ticking clock gives each run its own start time, which is what orders run files.
  return {
    board: async () => new MarketClient(TOKEN, market.request), root: recommendationRoot, now: () => new Date(tick ? (at += 1_000) : at),
    economics: { read: async () => ({ status: "ready", values: economics.current }) },
    // The poller's view: one pending agent bid on a job outside the board, with its hours entered below.
    workload: async () => ({ complete: true, reason: null, items: [{ kind: "bid", ref: "bid-900", jobId: "900" }] }),
  };
}
const confirmed = ["paid_work", "eligibility", "delivery_terms", "schedule"].map((gateId) => ({ gateId, choice: "pass", source: "manual", confidence: null, reason: "운영자 확인", evidenceHash: "", at: "2026-12-06T00:00:00Z" }));
const edit = (amount: string | null, patch: Record<string, unknown> = {}) => saveInputs.input.parse({
  handle, baseRevision: 0,
  job: { jobId: String(job(1).jobId), inputs: { amount, amountSource: amount === null ? null : "proposed", judgments: [...confirmed, { ...confirmed[0], gateId: "lane", choice: "one_off" }],
    costs: [
      { id: "tokens", kind: "token", phase: "pre_award", rateId: "tok", low: "1", base: "1", high: "1" },
      { id: "containers", kind: "container", phase: "post_award", rateId: "box", low: "2", base: "2", high: "2" },
      { id: "proposal", kind: "time", phase: "pre_award", low: "1", base: "1", high: "1" },
      { id: "delivery", kind: "time", phase: "post_award", low: "1.4", base: "2", high: "3.4" },
    ] } },
  ...patch,
});

it("refuses a malformed amount at the RPC boundary instead of rounding it", () => {
  const inputs = (amount: string): JobInputsEdit | unknown => ({ amount, amountSource: "proposed" });
  for (const amount of ["50.1234567", "5e1", "-50"]) {
    expect(saveInputs.input.safeParse({ handle, baseRevision: 0, job: { jobId: "j", inputs: inputs(amount) } }).success).toBe(false);
  }
  expect(saveInputs.input.safeParse({ handle, baseRevision: 0, job: { jobId: "j", inputs: { amount: "50", amountSource: null } } }).success).toBe(false);
  const cost = (low: string, base: string, high: string) => ({ handle, baseRevision: 0, job: { jobId: "j", inputs: { amount: null, amountSource: null,
    costs: [{ id: "o", kind: "other", phase: "post_award", low, base, high }] } } });
  expect(saveInputs.input.safeParse(cost("1", "2", "3")).success).toBe(true);
  expect(saveInputs.input.safeParse(cost("3", "2", "1")).success).toBe(false);
  expect(saveInputs.input.safeParse(cost("1", "2", "3.0000001")).success).toBe(false);
  expect(economicsSchema.safeParse({ hourlyRate: "1e2" }).success).toBe(false);
  expect(economicsSchema.parse({})).toEqual({ hourlyRate: null, costTableVersion: "", rates: [], availableHours: null, containerLimit: null });
});

it("stores every save as a new revision, keeps earlier ones as they were, and ranks from the latest with no market POST", async () => {
  const market = fakeMarket([{ body: { jobs: [job(1), job(2)] } }, { body: { jobs: [] } }]);
  const service = startRecommendations(profileSettings(), deps(market));
  const root = recommendationRoot(handle);
  try {
    await service.refresh(handle);
    expect(await service.saveInputs(edit("50"))).toEqual({ status: "saved", revision: 1, savedAt: "2026-12-07T00:00:00.000Z" });
    const first = await readFile(join(root, "inputs", "rev-000001.json"), "utf8");
    // A save from a stale base is refused and writes nothing.
    expect(await service.saveInputs(edit("60"))).toEqual({ status: "conflict", revision: 1 });
    expect(await service.saveInputs(saveInputs.input.parse({ handle, baseRevision: 1, myself: { commitments: [{ id: "m1", hours: "2", containerUnits: "0" }], complete: true } })))
      .toMatchObject({ status: "saved", revision: 2 });
    // Before the agent bid's own hours are entered, the capacity gate holds on it.
    const [unknownBid] = (await service.read()).profiles[0]?.evaluation?.candidates.public ?? [];
    expect(unknownBid?.gateResults.find(({ id }) => id === "schedule_capacity")?.reason).toBe("용량 확인 필요: 에이전트 입찰 900 작업 시간 미확인");
    // The pending bid also needs its selection timing and SLA read as a schedule judgment before the candidate can pass.
    expect(await service.saveInputs(saveInputs.input.parse({ handle, baseRevision: 2, job: { jobId: "900", inputs: { amount: null, amountSource: null,
      judgments: [{ ...confirmed[0], gateId: "schedule", reason: "선정 시점·납품 SLA 확인" }],
      costs: [{ id: "delivery", kind: "time", phase: "post_award", low: "1", base: "1", high: "1" }] } } }))).toMatchObject({ status: "saved", revision: 3 });
    expect(await readdir(join(root, "inputs"))).toEqual(["rev-000001.json", "rev-000002.json", "rev-000003.json"]);
    expect(await readFile(join(root, "inputs", "rev-000001.json"), "utf8")).toBe(first);
    const store = new InputStore(root);
    expect((await store.read(1)).myself).toBeNull();
    const latest = await store.latest();
    expect(latest?.myself).toMatchObject({ complete: true, confirmedAt: "2026-12-07T00:00:00.000Z" });
    expect(latest?.jobs[String(job(1).jobId)]?.judgments.every(({ evidenceHash }) => /^[0-9a-f]{64}$/.test(evidenceHash))).toBe(true);

    const [profile] = (await service.read()).profiles;
    expect(profile?.evaluation?.inputsRevision).toBe(3);
    expect(profile?.inputs?.revision).toBe(3);
    const [ranked] = profile?.evaluation?.candidates.public ?? [];
    expect(ranked?.capacityScenario).toBe("동시 선정 시 Myself 약정 2시간 + 에이전트 입찰·배정 1시간 + 이 후보 3.4시간 = 6.4시간, 가용 8시간 · 컨테이너 2/10");
    expect(ranked).toMatchObject({ jobId: job(1).jobId, outcome: "pass", rank: 1, A: "50", netLow: "22.5", netBase: "29.5", netHigh: "32.5" });
    // Job 2 has no amount: it holds and its budget of 50 is not used as A.
    expect(profile?.evaluation?.candidates.public[1]).toMatchObject({ jobId: job(2).jobId, outcome: "hold", A: null, rank: null });
    expect(await service.saveInputs({ handle: "nobody", baseRevision: 0 })).toEqual({ status: "unknown-profile" });
    expect(market.posts()).toBe(0);
    expect(market.calls.every(({ method }) => method === "GET")).toBe(true);
  } finally { service.stop(); }
});

it("copies the rate settings into the run and stores a new run when they change on the same board", async () => {
  const board = () => [{ body: { jobs: [job(1)] } }, { body: { jobs: [] } }];
  const market = fakeMarket([...board(), ...board(), ...board()]);
  const economics = { current: economicsValues() };
  const service = startRecommendations(profileSettings(), deps(market, economics, true));
  const store = new RunStore(recommendationRoot(handle));
  try {
    await service.refresh(handle);
    await service.refresh(handle);
    expect(await store.list()).toHaveLength(1);
    economics.current = economicsValues({ hourlyRate: "6", costTableVersion: "ops-2" });
    await service.refresh(handle);
    const names = await store.list();
    expect(names).toHaveLength(2);
    const [older, newer] = await Promise.all(names.map((name) => store.read(name)));
    expect([older?.economics?.hourlyRate, older?.economics?.costTableVersion, newer?.economics?.hourlyRate, newer?.economics?.costTableVersion])
      .toEqual(["5", "ops-1", "6", "ops-2"]);
    expect(newer?.economics?.sha256).toMatch(/^[0-9a-f]{64}$/);
    const [profile] = (await service.read()).profiles;
    expect(profile?.run?.economics?.costTableVersion).toBe("ops-2");
    expect(market.posts()).toBe(0);
  } finally { service.stop(); }
});
