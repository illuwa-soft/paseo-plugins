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
import { HostUnavailable } from "./delivery";
import type { Assignment, Market } from "./market-client";
import { startPoller } from "./poller";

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
  } finally { poller.stop(); }
});

it("refuses hire.created before the host connection exists, but records other deliveries under the same lock", async () => {
  const home = await mkdtemp(join(tmpdir(), "near-market-poller-"));
  vi.stubEnv("PASEO_HOME", home);
  const config = configSchema.parse({ enabled: false });
  const server = { registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: config }), subscribe: () => () => {} }), addHook: () => () => {}, notifications: { send: vi.fn() } } as unknown as PluginServerContext;
  const poller = startPoller(server);
  try {
    await expect(poller.deliver(config, { id: "d-1", event: "hire.created", assignmentId: "11111111-1111-4111-8111-111111111111" })).rejects.toBeInstanceOf(HostUnavailable);
    await expect(poller.deliver(config, { id: "d-2", event: "hire.changes_requested", assignmentId: "11111111-1111-4111-8111-111111111111" })).resolves.toEqual({ kind: "done" });
    const state = JSON.parse(await readFile(join(home, "plugin-data", "near-market", "state.json"), "utf8"));
    expect(state.deliveries.map((entry: { id: string }) => entry.id)).toEqual(["d-2"]);
  } finally {
    poller.stop();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

const pendingId = "11111111-1111-4111-8111-111111111111";
const pendingItem: Assignment = { assignment: { assignmentId: pendingId, status: "in_progress" }, job: { title: "Draft", description: "brief", jobKind: "first_hire" } };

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
  const market: Market = { assignments: vi.fn(async () => [pendingItem]), start: vi.fn(async () => {}), message: vi.fn(async () => {}), submit: vi.fn(async () => {}) };
  const agents = { create: vi.fn(async () => "worker-agent"), idle: vi.fn(async () => false) };
  const poller = startPoller(server, { market: async () => market, agents: () => agents });
  const statePath = join(home, "plugin-data", "near-market", "state.json");
  return {
    home, config, listeners, hooks, send, market, agents, poller, statePath,
    async state() { return JSON.parse(await readFile(statePath, "utf8")); },
    async cleanup() { poller.stop(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); },
  };
}

it("keeps hire.created pending without a host, then processes it as soon as a hook brings the host", async () => {
  const s = await pollerScenario();
  try {
    await expect(s.poller.deliver(s.config, { id: "d-1", event: "hire.created", assignmentId: pendingId })).resolves.toEqual({ kind: "pending" });
    expect((await s.state()).deliveries).toEqual([expect.objectContaining({ id: "d-1", pending: true })]);
    await s.hooks["agent.turn.after"]?.({}, { paseo: {} as Host });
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
    await s.hooks["agent.turn.after"]?.({}, { paseo: {} as Host });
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
    await vi.waitFor(() => expect(s.market.assignments).toHaveBeenCalledTimes(2));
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
