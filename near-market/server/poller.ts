import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences, type Config, type Status } from "../shared/contracts";
import { assignmentAgents, ModelUnavailable, resolveModel, type Host } from "./agent";
import { processAssignment, readDeliverable } from "./assignment";
import { deliverEvent, HostUnavailable, type Delivery, type Worker } from "./delivery";
import { MarketClient, readToken, VaultLocked, MarketError } from "./market-client";
import { StateStore, type State } from "./state";

export function startPoller(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);
  const store = new StateStore(join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "near-market"));
  let host: Host | null = null;
  let stopped = false;
  let busy = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status: Status = { phase: "waiting-for-host", lastPollAt: null, nextPollAt: null, assignments: [] };
  // Polling and webhook deliveries take the state lock one at a time inside this process;
  // StateStore.locked still refuses a second process.
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const run = queue.then(action);
    queue = run.catch(() => {});
    return run;
  }
  const account = (config: Config) => `${config.handle}:${config.bitwardenFolder}:${config.bitwardenItem}`;
  function remember(state: State): void {
    status.assignments = Object.entries(state.rows).map(([id, row]) => ({ id, phase: row.phase, agentId: row.agentId, attempts: row.attempts, nextAttemptAt: row.nextAttemptAt }));
  }
  async function open(config: Config): Promise<Worker> {
    if (!host) throw new HostUnavailable();
    const currentHost = host;
    const resolvedConfig = { ...config, model: await resolveModel(currentHost.providers, config.provider, config.model, store.root) };
    const market = new MarketClient(await readToken(config));
    return { market, agents: assignmentAgents(currentHost, store.root), config: resolvedConfig, deliverable: (id) => readDeliverable(store.root, id) };
  }

  async function tick(): Promise<void> {
    if (stopped || busy) return;
    busy = true;
    let delay = 300_000;
    try {
      const document = await settings.read();
      if (document.status !== "ready") { status.phase = "invalid-settings"; return; }
      const config: Config = document.values;
      delay = config.pollSeconds * 1000;
      if (!config.enabled) { status.phase = "disabled"; return; }
      if (!host) { status.phase = "waiting-for-host"; return; }
      const currentHost = host;
      const resolvedConfig = { ...config, model: await resolveModel(currentHost.providers, config.provider, config.model, store.root) };
      await serial(() => store.locked(async () => {
        const state = await store.read(account(config));
        const market = new MarketClient(await readToken(config));
        const items = await market.assignments();
        status.lastPollAt = Date.now();
        for (const item of items) {
          if (stopped) break;
          await processAssignment({ item, state, config: resolvedConfig, market, agents: assignmentAgents(currentHost, store.root), save: () => store.write(state), deliverable: (id) => readDeliverable(store.root, id), now: Date.now() });
        }
        remember(state);
      }));
      failures = 0;
      status.phase = "polling";
    } catch (error) {
      failures += 1;
      const previousPhase = status.phase;
      status.phase = error instanceof VaultLocked ? "vault-locked" : error instanceof ModelUnavailable ? "model-unavailable" : "poll-failed";
      delay = Math.max(delay, Math.min(3_600_000, 30_000 * 2 ** Math.min(failures - 1, 7)), error instanceof MarketError ? error.retryAfterMs : 0);
      if (error instanceof ModelUnavailable && previousPhase !== "model-unavailable") {
        await server.notifications.send({ title: "NEAR Market", body: "Provider 기본 모델을 확인할 수 없습니다. 모델 설정과 Provider 연결을 확인해 주세요. 에이전트는 생성하지 않았습니다.", key: "model-unavailable", open: { type: "screen", screenId: "market" } }).catch(() => {});
      }
      if (error instanceof VaultLocked && previousPhase !== "vault-locked") {
        await server.notifications.send({ title: "NEAR Market", body: "Bitwarden이 잠겨 있습니다. 호스트에서 rbw unlock 후 다음 polling을 기다려 주세요.", key: "vault-locked", open: { type: "screen", screenId: "market" } }).catch(() => {});
      }
    } finally {
      busy = false;
      if (!stopped) { status.nextPollAt = Date.now() + delay; timer = setTimeout(() => { void tick(); }, delay); }
    }
  }
  function wake(): void {
    if (timer) clearTimeout(timer);
    if (!busy && !stopped) void tick();
  }
  const unsubscribe = settings.subscribe(() => wake());
  const off = [
    server.addHook("agent.turn.before", async (_event, context) => { host = context.paseo; }),
    server.addHook("agent.turn.after", async (_event, context) => { host = context.paseo; }),
  ];
  void tick();
  return {
    settings,
    deliver(config: Config, delivery: Delivery): Promise<"duplicate" | "done"> {
      return serial(() => store.locked(async () => {
        const state = await store.read(account(config));
        try { return await deliverEvent({ state, save: () => store.write(state), now: Date.now(), open: () => open(config) }, delivery); }
        finally { remember(state); }
      }));
    },
    remember(value: Host) { const first = host === null; host = value; if (first) wake(); },
    status() { return status; },
    stop() { stopped = true; if (timer) clearTimeout(timer); unsubscribe(); off.forEach((cleanup) => cleanup()); },
  };
}
