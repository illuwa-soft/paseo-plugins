import { createHmac } from "node:crypto";
import { request } from "node:http";
import { startWebhook } from "./webhook";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../shared/contracts";
import type { Host } from "./agent";
import { HostUnavailable, PollerStopped } from "./delivery";
import type { Assignment, Market } from "./market-client";
import { STOP_WAIT_MS, startPoller } from "./poller";

afterEach(() => { vi.useRealTimers(); });

it("notifies on entering model-unavailable after another error, without repeated notifications", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockRejectedValueOnce(new Error("settings_unavailable")).mockResolvedValue({ status: "ready", revision: "1", values: configSchema.parse({ enabled: true }) });
  const send = vi.fn().mockResolvedValue(undefined);
  const server = { registerSettings: () => ({ read, subscribe: () => () => {} }), addHook: () => () => {}, notifications: { send } } as unknown as PluginServerContext;
  const listModels = vi.fn().mockResolvedValue({ models: [] });
  const host = { providers: { listModels } } as unknown as Host;
  const poller = startPoller(server);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.status().phase).toBe("poll-failed");
    poller.remember(host);
    await vi.advanceTimersByTimeAsync(0);
    expect(poller.status().phase).toBe("model-unavailable");
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ key: "model-unavailable" }));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(send).toHaveBeenCalledOnce();
  } finally { await poller.stop(); }
});

it("refuses hire.created and change requests before the host connection exists, but records other deliveries under the same lock", async () => {
  const home = await mkdtemp(join(tmpdir(), "near-market-poller-"));
  vi.stubEnv("PASEO_HOME", home);
  const config = configSchema.parse({ enabled: false });
  const server = { registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: config }), subscribe: () => () => {} }), addHook: () => () => {}, notifications: { send: vi.fn() } } as unknown as PluginServerContext;
  const poller = startPoller(server);
  try {
    await expect(poller.deliver(config, { id: "d-1", event: "hire.created", assignmentId: "11111111-1111-4111-8111-111111111111" })).rejects.toBeInstanceOf(HostUnavailable);
    // With polling off a change request is handled at once, so it needs the host like hire.created.
    await expect(poller.deliver(config, { id: "d-c", event: "hire.changes_requested", assignmentId: "11111111-1111-4111-8111-111111111111" })).rejects.toBeInstanceOf(HostUnavailable);
    await expect(poller.deliver(config, { id: "d-2", event: "message.created", assignmentId: "11111111-1111-4111-8111-111111111111" })).resolves.toEqual({ kind: "done" });
    const state = JSON.parse(await readFile(join(home, "plugin-data", "near-market", "state.json"), "utf8"));
    expect(state.deliveries.map((entry: { id: string }) => entry.id)).toEqual(["d-2"]);
  } finally {
    await poller.stop();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

const pendingId = "11111111-1111-4111-8111-111111111111";
const pendingItem: Assignment = { assignment: { assignmentId: pendingId, status: "in_progress" }, job: { title: "Draft", description: "brief", jobKind: "first_hire" } };

it("publishes a manual query as one snapshot and keeps the previous bids as stale when bids fail", async () => {
  const home = await mkdtemp(join(tmpdir(), "near-market-dashboard-"));
  const config = configSchema.parse({});
  const settings = { read: async () => ({ status: "ready" as const, revision: "1", values: config }), subscribe: () => () => {} };
  const server = {
    addHook: () => () => {}, notifications: { send: vi.fn() },
  } as unknown as PluginServerContext;
  const agents = { create: vi.fn(), send: vi.fn(), idle: vi.fn() };
  const market: Market = {
    assignments: vi.fn(async () => [pendingItem]),
    bids: vi.fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ bids: [{ bidId: "bid-1", jobId: "bid-job", status: "pending" }], total: 1 })
      .mockRejectedValueOnce(new Error("unavailable")),
    start: vi.fn(), message: vi.fn(), messages: vi.fn(), submit: vi.fn(),
  };
  const poller = startPoller(server, { market: async () => market, agents: () => agents }, { root: home, settings });
  try {
    poller.query();
    // A failed bid read leaves the poll and the assignment list alone, and the bid count unknown rather than 0.
    await vi.waitFor(() => expect(poller.dashboard(config)).toMatchObject({
      querying: false, jobs: [{ title: "Draft" }], bids: [], openBids: null, connection: "connected",
      bidScope: { result: "unavailable", stale: false, lastSuccessAt: null, key: "ready" },
    }));
    poller.query();
    await vi.waitFor(() => expect(poller.dashboard(config)).toMatchObject({
      querying: false, jobs: [{ title: "Draft" }], bids: [{ title: "bid-job" }], openBids: 1, connection: "connected",
      bidScope: { result: "ok", stale: false },
    }));
    const succeededAt = poller.dashboard(config).bidScope.lastSuccessAt;
    expect(succeededAt).toEqual(expect.any(Number));
    poller.query();
    await vi.waitFor(() => expect(poller.dashboard(config)).toMatchObject({
      querying: false, jobs: [{ title: "Draft" }], bids: [{ title: "bid-job" }], openBids: 1, connection: "connected",
      bidScope: { result: "unavailable", stale: true, lastSuccessAt: succeededAt },
    }));
    expect(agents.create).not.toHaveBeenCalled();
    expect(market.assignments).toHaveBeenCalledTimes(3);
  } finally {
    await poller.stop();
    await rm(home, { recursive: true, force: true });
  }
});

async function pollerScenario() {
  const home = await mkdtemp(join(tmpdir(), "near-market-poller-"));
  vi.stubEnv("PASEO_HOME", home);
  const config = configSchema.parse({ enabled: true, model: "test-model", webhookEnabled: true });
  const listeners: (() => void)[] = [];
  const hooks: Record<string, (event: unknown, context: { paseo: Host }) => Promise<void>> = {};
  const send = vi.fn().mockResolvedValue(undefined);
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: config }), subscribe: (listener: () => void) => { listeners.push(listener); return () => {}; } }),
    addHook: (name: string, handler: (event: unknown, context: { paseo: Host }) => Promise<void>) => { hooks[name] = handler; return () => {}; },
    notifications: { send },
  } as unknown as PluginServerContext;
  const market: Market = { assignments: vi.fn(async () => [pendingItem]), start: vi.fn(async () => {}), message: vi.fn(async () => {}), messages: vi.fn(async () => []), submit: vi.fn(async () => {}) };
  const agents = { create: vi.fn(async () => "worker-agent"), send: vi.fn(async () => {}), idle: vi.fn(async () => false) };
  const poller = startPoller(server, { market: async () => market, agents: () => agents });
  const refresh = vi.fn(async () => ({ agent: { labels: { "near-market.assignment": pendingId } } }));
  const host = { agents: { ref: () => ({ refresh }) } } as unknown as Host;
  const statePath = join(home, "plugin-data", "near-market", "state.json");
  return {
    home, config, listeners, hooks, send, market, agents, poller, statePath, host, refresh,
    async state() { return JSON.parse(await readFile(statePath, "utf8")); },
    async cleanup() { await poller.stop(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); },
  };
}

it("stop() waits for the in-flight tick's state write, and nothing writes after it", async () => {
  const s = await pollerScenario();
  let release = () => {};
  s.agents.create.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve("worker-agent"); }));
  try {
    s.poller.remember(s.host);
    await vi.waitFor(() => expect(s.agents.create).toHaveBeenCalledOnce());
    let stopped = false;
    const stopping = s.poller.stop().then(() => { stopped = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
    release();
    await stopping;
    const written = await readFile(s.statePath, "utf8");
    expect(JSON.parse(written).rows[pendingId]).toMatchObject({ phase: "active", agentId: "worker-agent" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await readFile(s.statePath, "utf8")).toBe(written);
  } finally { release(); await s.cleanup(); }
});

it("refuses a delivery after stop() without writing state", async () => {
  const s = await pollerScenario();
  await s.poller.stop();
  try {
    await expect(s.poller.deliver(s.config, { id: "d-1", event: "message.created", assignmentId: pendingId })).rejects.toBeInstanceOf(PollerStopped);
    await expect(readFile(s.statePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await s.cleanup(); }
});

it("a turn hook queued behind the running tick resolves quietly when stop() refuses its read", async () => {
  const s = await pollerScenario();
  let release = () => {};
  s.agents.create.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve("worker-agent"); }));
  try {
    s.poller.remember(s.host);
    await vi.waitFor(() => expect(s.agents.create).toHaveBeenCalledOnce());
    const hook = s.hooks["agent.turn.after"]!(workerTurn, { paseo: s.host });
    const stopping = s.poller.stop();
    release();
    await stopping;
    await expect(hook).resolves.toBeUndefined();
  } finally { release(); await s.cleanup(); }
});

it("stop() gives up waiting on a hung tick after STOP_WAIT_MS", async () => {
  const s = await pollerScenario();
  s.agents.create.mockImplementationOnce(() => new Promise(() => {}));
  try {
    s.poller.remember(s.host);
    await vi.waitFor(() => expect(s.agents.create).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    const stopping = s.poller.stop();
    await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
    await expect(stopping).resolves.toBeUndefined();
  } finally { vi.useRealTimers(); await s.cleanup(); }
});

it("keeps hire.created pending without a host, then processes it as soon as a hook brings the host", async () => {
  const s = await pollerScenario();
  try {
    await expect(s.poller.deliver(s.config, { id: "d-1", event: "hire.created", assignmentId: pendingId })).resolves.toEqual({ kind: "pending" });
    expect((await s.state()).deliveries).toEqual([expect.objectContaining({ id: "d-1", pending: true })]);
    await s.hooks["agent.turn.after"]?.({ agent: { id: "unrelated" } }, { paseo: s.host });
    await vi.waitFor(async () => {
      const state = await s.state();
      expect(state.rows[pendingId]?.phase).toBe("active");
      expect(state.deliveries[0].pending).toBeUndefined();
    });
    expect(s.agents.create).toHaveBeenCalledOnce();
    expect(s.send).not.toHaveBeenCalled();
  } finally { await s.cleanup(); }
});

it("notifies once when a webhook delivery stays pending for more than ten minutes", async () => {
  const s = await pollerScenario();
  try {
    const old = Date.now() - 11 * 60_000;
    await mkdir(join(s.home, "plugin-data", "near-market"), { recursive: true });
    const account = `${s.config.handle}:${s.config.bitwardenFolder}:${s.config.bitwardenItem}`;
    await writeFile(s.statePath, JSON.stringify({ version: 1, account, rows: {}, deliveries: [{ id: "d-old", event: "hire.created", assignmentId: pendingId, at: old, pending: true }] }));
    s.listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledWith(expect.objectContaining({ key: "webhook-pending" })));
    s.listeners.forEach((listener) => listener());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(s.send).toHaveBeenCalledOnce();
  } finally { await s.cleanup(); }
});

it("notifies once per assignment when polling settles a pending webhook hire into a terminal state", async () => {
  const s = await pollerScenario();
  try {
    vi.mocked(s.agents.create).mockRejectedValue(new Error("timeout"));
    await expect(s.poller.deliver(s.config, { id: "d-1", event: "hire.created", assignmentId: pendingId })).resolves.toEqual({ kind: "pending" });
    await s.hooks["agent.turn.after"]?.({ agent: { id: "unrelated" } }, { paseo: s.host });
    await vi.waitFor(async () => {
      const state = await s.state();
      expect(state.rows[pendingId]?.phase).toBe("uncertain");
      expect(state.deliveries[0].pending).toBeUndefined();
    });
    await vi.waitFor(() => expect(s.send).toHaveBeenCalledWith(expect.objectContaining({ key: `webhook-attention-${pendingId}` })));
    s.listeners.forEach((listener) => listener());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(s.send.mock.calls.filter(([message]) => message.key === `webhook-attention-${pendingId}`)).toHaveLength(1);
  } finally { await s.cleanup(); }
});

// Exercise the receiver with the real poller delivery callback and persisted state.
it.each(["legacy", "handle"])("keeps polling and signed webhooks working after vault moves with %s state", async (format) => {
  const s = await pollerScenario();
  const row = { phase: "active", agentId: "existing-agent", attempts: 0, nextAttemptAt: 0 };
  const secret = "whsec_account_identity_test_only_0123456789";
  await mkdir(join(s.home, "plugin-data", "near-market"), { recursive: true });
  const account = format === "legacy" ? `${s.config.handle}:${s.config.bitwardenFolder}:${s.config.bitwardenItem}` : s.config.handle;
  await writeFile(s.statePath, JSON.stringify({ version: 1, account, rows: { [pendingId]: row }, deliveries: [] }));
  const webhook = startWebhook({ settings: s.poller.settings, notifications: { send: s.send }, deliver: s.poller.deliver, readSecret: async () => secret, port: 0 });
  const port = await webhook.ready();
  async function send(id: string) {
    const body = JSON.stringify({ event: "hire.changes_requested", assignment_id: pendingId });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    return new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: port ?? 0, path: `/hooks/market.near.ai/${s.config.handle}`, method: "POST", headers: { "content-type": "application/json", "x-market-event": "hire.changes_requested", "x-market-delivery": id, "x-market-timestamp": timestamp, "x-market-signature": `sha256=${signature}` } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(body);
    });
  }
  try {
    s.config.bitwardenFolder = "moved/folder";
    s.poller.remember({} as Host);
    await vi.waitFor(() => expect(s.poller.status().phase).toBe("polling"));
    expect(await send("folder-moved")).toBe(200);
    s.config.bitwardenItem = "MOVED_TOKEN";
    s.listeners.forEach((listener) => listener());
    // The change request woke one tick and the settings change another.
    await vi.waitFor(() => expect(s.market.assignments).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(s.poller.status().phase).toBe("polling"));
    expect(await send("item-moved")).toBe(200);
    expect((await s.state()).account).toBe(s.config.handle);
    expect((await s.state()).rows[pendingId]).toEqual(row);
    expect((await s.state()).deliveries.map((entry: { id: string }) => entry.id)).toEqual(["folder-moved", "item-moved"]);
    expect(s.agents.create).not.toHaveBeenCalled();
    s.config.handle = "different-account";
    s.listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(s.poller.status().phase).toBe("poll-failed"));
    expect(await send("account-changed")).toBe(500);
    expect((await s.state()).rows[pendingId]).toEqual(row);
    expect((await s.state()).deliveries).toHaveLength(2);
  } finally { await webhook.stop(); await s.cleanup(); }
});

/**
 * Waits, right after remember(), until the setup ticks are done: a wake during setup reruns the tick at once
 * (nextPollAt = now). A later wake() keeps the old nextPollAt, so this cannot see a tick started by it.
 */
async function settled(s: { poller: { status(): { phase: string; nextPollAt: number | null } } }) {
  await vi.waitFor(() => {
    const { phase, nextPollAt } = s.poller.status();
    expect(phase).toBe("polling");
    expect(nextPollAt! - Date.now()).toBeGreaterThan(1_000);
  });
}

const workerTurn = { agent: { id: "worker-agent" }, turnId: "turn-1" };

it("submits an active assignment promptly after its worker turn ends and coalesces repeated hooks", async () => {
  const s = await pollerScenario();
  try {
    s.poller.remember(s.host);
    // Settle before the deliverable exists, so only the hooks' poll can submit it.
    await settled(s);
    await mkdir(join(s.home, "plugin-data", "near-market", "deliverables"), { recursive: true });
    await writeFile(join(s.home, "plugin-data", "near-market", "deliverables", `${pendingId}.md`), "# Ready");
    s.agents.idle.mockResolvedValue(true);
    vi.mocked(s.market.assignments).mockClear();
    await Promise.all(Array.from({ length: 5 }, () => s.hooks["agent.turn.after"]!(workerTurn, { paseo: s.host })));
    await vi.waitFor(() => expect(s.market.submit).toHaveBeenCalledWith(pendingId, "# Ready"));
    // The row is saved after submit resolves, and the phase was already "polling" before the hooks.
    await vi.waitFor(async () => expect((await s.state()).rows[pendingId].phase).toBe("submitted"));
    expect(s.market.assignments).toHaveBeenCalledOnce();
  } finally { await s.cleanup(); }
});

it("does not poll for unrelated, mismatched or terminal assignment agents", async () => {
  const s = await pollerScenario();
  try {
    s.poller.remember(s.host);
    await settled(s);
    vi.mocked(s.market.assignments).mockClear();
    const context = { paseo: s.host };
    await s.hooks["agent.turn.after"]!({ agent: { id: "other" } }, context);
    s.refresh.mockResolvedValueOnce({ agent: { labels: { "near-market.assignment": "other" } } });
    await s.hooks["agent.turn.after"]!(workerTurn, context);
    const state = await s.state();
    state.rows[pendingId].phase = "submitted";
    await writeFile(s.statePath, JSON.stringify(state));
    await s.hooks["agent.turn.after"]!(workerTurn, context);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(s.market.assignments).not.toHaveBeenCalled();
  } finally { await s.cleanup(); }
});

it("reruns a busy tick when the assignment worker finishes during its market request", async () => {
  const s = await pollerScenario();
  let release = () => {};
  try {
    s.poller.remember(s.host);
    await settled(s);
    const request = new Promise<Assignment[]>((resolve) => { release = () => resolve([pendingItem]); });
    vi.mocked(s.market.assignments).mockClear().mockReturnValueOnce(request);
    s.listeners.forEach((listener) => listener());
    await vi.waitFor(() => expect(s.market.assignments).toHaveBeenCalledTimes(1));
    await s.hooks["agent.turn.after"]!(workerTurn, { paseo: s.host });
    release();
    await vi.waitFor(() => expect(s.market.assignments).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(s.poller.status().phase).toBe("polling"));
  } finally { release(); await s.cleanup(); }
});

it("wakes the polling tick at once when a change request arrives", async () => {
  const s = await pollerScenario();
  try {
    s.poller.remember(s.host);
    await vi.waitFor(() => { expect(s.market.assignments).toHaveBeenCalled(); });
    await vi.waitFor(async () => { expect((await s.state()).rows[pendingId]?.phase).toBe("active"); });
    const calls = vi.mocked(s.market.assignments).mock.calls.length;
    await expect(s.poller.deliver(s.config, { id: "c-1", event: "hire.changes_requested", assignmentId: pendingId })).resolves.toEqual({ kind: "done", wake: true });
    await vi.waitFor(() => { expect(vi.mocked(s.market.assignments).mock.calls.length).toBeGreaterThan(calls); });
  } finally { await s.cleanup(); }
});

it("keeps processing the rest of a tick when one assignment's thread read fails", async () => {
  const s = await pollerScenario();
  const failing: Assignment = { assignment: { assignmentId: "22222222-2222-4222-8222-222222222222", status: "in_progress", deliverableUrl: "https://market.test/d/1", submittedAt: "2026-12-01T00:00:00Z" }, job: { title: "Old", description: "brief", jobKind: "first_hire" } };
  vi.mocked(s.market.assignments).mockResolvedValue([failing, pendingItem]);
  vi.mocked(s.market.messages).mockRejectedValue(new Error("thread_unavailable"));
  try {
    s.poller.remember(s.host);
    // The row turns active mid-tick; the phase becomes "polling" only when the tick finishes.
    await vi.waitFor(async () => {
      expect((await s.state()).rows[pendingId]?.phase).toBe("active");
      expect(s.poller.status().phase).toBe("polling");
    });
    expect((await s.state()).rows[failing.assignment.assignmentId]).toMatchObject({ phase: "submitted", agentId: null, attempts: 1 });
  } finally { await s.cleanup(); }
});
