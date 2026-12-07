import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, expect, it, vi } from "vitest";
import { configSchema } from "../shared/contracts";

const poller = vi.hoisted(() => ({ root: "", stops: new Map<string, () => Promise<void>>() }));
vi.mock("./poller", () => ({
  workerRoot: () => poller.root,
  startPoller: vi.fn((_server: unknown, _deps: unknown, options: { settings: { read(): Promise<{ values: { handle: string } }> } }) => {
    // Like the real poller, repeat stop() calls share one promise.
    let stopping: Promise<void> | undefined;
    const stop = async () => { const { values } = await options.settings.read(); await poller.stops.get(values.handle)?.(); };
    return { remember: vi.fn(), stop: vi.fn(() => (stopping ??= stop())) };
  }),
}));

const { startPoller } = await import("./poller");
const { manageProfiles } = await import("./profiles");

afterEach(async () => { vi.mocked(startPoller).mockClear(); poller.stops.clear(); await rm(poller.root, { recursive: true, force: true }); });

it("stops removed profiles' pollers in parallel", async () => {
  poller.root = await mkdtemp(join(tmpdir(), "near-market-profiles-"));
  const [a, b, c] = ["a", "b", "c"].map((handle) => configSchema.parse({ handle }));
  let values = { profiles: [a, b, c] };
  let listener = () => {};
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values }), subscribe: (next: () => void) => { listener = next; return () => {}; } }),
  } as unknown as PluginServerContext;
  const runtime = manageProfiles(server);
  expect(await runtime.read()).toHaveLength(3);
  const held: string[] = [];
  const releases: (() => void)[] = [];
  for (const handle of ["a", "b"]) poller.stops.set(handle, () => new Promise((resolve) => { held.push(handle); releases.push(() => resolve()); }));
  values = { profiles: [c] };
  listener();
  // Both removed pollers are stopping at once; one at a time would hold only "a".
  await vi.waitFor(() => expect(held.sort()).toEqual(["a", "b"]));
  releases.forEach((release) => release());
  expect(await runtime.read()).toHaveLength(1);
  await runtime.stop();
});

it("stop() during a sync that is stopping a removed profile starts no new pollers", async () => {
  poller.root = await mkdtemp(join(tmpdir(), "near-market-profiles-"));
  const a = configSchema.parse({ handle: "a" });
  const b = configSchema.parse({ handle: "b" });
  let values = { profiles: [a, b] };
  let listener = () => {};
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values }), subscribe: (next: () => void) => { listener = next; return () => {}; } }),
  } as unknown as PluginServerContext;
  const runtime = manageProfiles(server);
  expect(await runtime.read()).toHaveLength(2);
  let release: (() => void) | undefined;
  poller.stops.set("a", () => new Promise((resolve) => { release = () => resolve(); }));
  values = { profiles: [b] };
  listener();
  // The sync is now waiting on the removed profile's poller.
  await vi.waitFor(() => expect(release).toBeDefined());
  const stopping = runtime.stop();
  release!();
  await stopping;
  expect(startPoller).toHaveBeenCalledTimes(2);
});
