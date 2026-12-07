import { createHash } from "node:crypto";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { configuredProfiles, preferences, type Config } from "../shared/contracts";
import type { Host } from "./agent";
import { startPoller, workerRoot } from "./poller";
import { StateStore } from "./state";

export function manageProfiles(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const root = workerRoot();
  const legacy = new StateStore(root).owner();
  void legacy.catch(() => {});
  const entries = new Map<string, {
    config: Config;
    wake: () => void;
    worker: ReturnType<typeof startPoller>;
  }>();
  let host: Host | undefined;
  let stopped = false;
  let queue: Promise<unknown> = Promise.resolve();

  function sync() {
    const run = queue.then(async () => {
      if (stopped) return [];
      const [document, legacyOwner] = await Promise.all([settings.read(), legacy]);
      if (stopped) return [];
      const profiles = document.status === "ready" ? configuredProfiles(document.values) : [];
      // A profile re-added later reuses its root, so its old poller must be done writing first.
      // They stay in entries until then, so a stop() meanwhile waits for the same stop() promises.
      const removed = [...entries].filter(([handle]) => !profiles.some((profile) => profile.handle === handle));
      await Promise.all(removed.map(([, entry]) => entry.worker.stop()));
      removed.forEach(([handle]) => entries.delete(handle));
      // stop() may have run while a removed profile's poller was stopping; start nothing after it.
      if (stopped) return [];
      return profiles.map((config) => {
        const existing = entries.get(config.handle);
        if (existing) {
          if (JSON.stringify(existing.config) !== JSON.stringify(config)) {
            existing.config = config;
            existing.wake();
          }
          return existing;
        }
        let wake = () => {};
        const entry = () => entries.get(config.handle)?.config ?? config;
        const legacyMatches = legacyOwner === config.handle || legacyOwner?.split(":", 3)[0] === config.handle;
        const profileRoot = legacyMatches ? root : join(root, "profiles", createHash("sha256").update(config.handle).digest("hex"));
        const worker = startPoller(server, undefined, {
          root: profileRoot,
          settings: {
            async read() { return { ...document, status: "ready", values: entry() }; },
            subscribe(listener) { wake = () => { void Promise.resolve(listener({ ...document, status: "ready", values: entry() })).catch(() => {}); }; return () => { wake = () => {}; }; },
          },
        });
        const created = { config, worker, wake: () => wake() };
        entries.set(config.handle, created);
        if (host) worker.remember(host);
        return created;
      });
    });
    queue = run.catch(() => {});
    return run;
  }

  const unsubscribe = settings.subscribe(() => { void sync().catch(() => {}); });
  void sync().catch(() => {});

  return {
    settings,
    async read(value?: Host) {
      if (value) host = value;
      const active = await sync();
      if (value) active.forEach(({ worker }) => worker.remember(value));
      return active;
    },
    async stop(): Promise<void> {
      stopped = true;
      unsubscribe();
      const workers = [...entries.values()].map(({ worker }) => worker.stop());
      entries.clear();
      await Promise.all(workers);
    },
  };
}
