import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../shared/contracts";
import type { Host } from "./agent";
import { HostUnavailable } from "./delivery";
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
    await expect(poller.deliver(config, { id: "d-2", event: "hire.changes_requested", assignmentId: "11111111-1111-4111-8111-111111111111" })).resolves.toBe("done");
    const state = JSON.parse(await readFile(join(home, "plugin-data", "near-market", "state.json"), "utf8"));
    expect(state.deliveries.map((entry: { id: string }) => entry.id)).toEqual(["d-2"]);
  } finally {
    poller.stop();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});
