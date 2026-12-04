import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../shared/contracts";
import type { Host } from "./agent";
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
