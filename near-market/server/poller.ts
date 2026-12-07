import { mkdir, open as openFile, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { preferences, type BidScope, type Config, type ProfileStatus, type Status } from "../shared/contracts";
import { assignmentAgents, ModelUnavailable, resolveModel, type Host } from "./agent";
import { processAssignment, readDeliverable, type Agents } from "./assignment";
import { createAnnouncer, createReworkAnnouncer } from "./attention";
import { deliverEvent, HostUnavailable, oldestPending, PollerStopped, settlePending, type Delivery, type DeliveryResult, type Worker } from "./delivery";
import { BidsFailure, MarketClient, readToken, VaultLocked, MarketError, type Assignment, type Bids, type Market } from "./market-client";
import { createBinding, selfEvidence, type BindingRecord } from "./binding";
import { observeJob, projectJobs } from "./jobs";
import { StateStore, type State } from "./state";

/** A webhook hire left pending this long without polling finishing it notifies the user. */
export const PENDING_NOTICE_MS = 10 * 60_000;
/** How long stop() waits for the in-flight tick and the state write in progress, so a hung market call cannot block unload. */
export const STOP_WAIT_MS = 5_000;

export interface PollerDeps {
  market(config: Config): Promise<Market>;
  agents(host: Host, root: string): Agents;
}

const defaultDeps: PollerDeps = {
  market: async (config) => new MarketClient(await readToken(config)),
  agents: assignmentAgents,
};

// The last bid list read successfully, kept beside state.json so a restart still shows it as stale.
const BIDS_FILE = "bids.json";
const savedBidsSchema = z.object({
  version: z.literal(1),
  account: z.string(),
  at: z.number(),
  bids: z.object({ bids: z.array(z.unknown()), total: z.number().int().nonnegative() }),
});
type SavedBids = { at: number; bids: Bids };
type BidRead = { saved: SavedBids | null; result: NonNullable<BidScope["result"]>; fresh: boolean };

async function loadBids(root: string, account: string): Promise<SavedBids | null> {
  const raw = await readFile(join(root, BIDS_FILE), "utf8").catch(() => null);
  if (raw === null) return null;
  const saved = savedBidsSchema.safeParse((() => { try { return JSON.parse(raw); } catch { return null; } })()).data;
  return saved && saved.account === account ? { at: saved.at, bids: saved.bids } : null;
}

async function saveBids(root: string, account: string, saved: SavedBids): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.bids-${randomUUID()}.tmp`);
  try {
    const file = await openFile(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify({ version: 1, account, ...saved })); await file.sync(); } finally { await file.close(); }
    await rename(temporary, join(root, BIDS_FILE));
  } finally { await rm(temporary, { force: true }); }
}

/** The bid tab's result for a failed read: 401/403 is a key or permission problem, anything else is transient. */
export function bidReadResult(error: unknown): NonNullable<BidScope["result"]> {
  return BidsFailure.from(error).kind === "auth" ? "auth-failed" : "unavailable";
}

export const workerRoot = () => join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "near-market");

export function startPoller(server: PluginServerContext, deps: PollerDeps = defaultDeps, options?: {
  settings: Pick<ReturnType<typeof server.registerSettings<typeof preferences.schema>>, "read" | "subscribe">;
  root: string;
}) {
  const settings = options?.settings ?? server.registerSettings(preferences);
  const store = new StateStore(options?.root ?? workerRoot());
  let host: Host | null = null;
  const reworking = new Set<string>();
  let stopped = false;
  let busy = false;
  let again = false;
  let requested = false;
  let connection: ProfileStatus["connection"] = null;
  let workspaceId: string | null = null;
  let snapshot: Pick<ProfileStatus, "jobs" | "bids" | "openBids"> = { jobs: [], bids: [], openBids: null };
  let items: Assignment[] | undefined;
  // The bid tab's own state: a failed bid read never fails the poll and never empties the list.
  let lastBids: SavedBids | null = null;
  let bidsLoaded = false;
  let bidKey: BidScope["key"] = "unknown";
  let bidResult: BidScope["result"] = null;
  let bidsStale = false;
  // Which agent the key acts as; checked from this key's own records and the public profile.
  const binding = createBinding(options?.root ?? workerRoot());
  const verifiedAgent = () => { const record = binding.current(); return record?.status === "verified" ? record.agentId : null; };
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  let ticking: Promise<void> = Promise.resolve();
  let stopping: Promise<void> | undefined;
  let pendingNoticed = false;
  const announce = createAnnouncer(server.notifications);
  const notice = createReworkAnnouncer(server.notifications);
  let status: Status = { phase: "waiting-for-host", lastPollAt: null, nextPollAt: null, assignments: [] };
  // Polling and webhook deliveries take the state lock one at a time inside this process;
  // StateStore.locked still refuses a second process.
  let queue: Promise<unknown> = Promise.resolve();
  // An action that starts after stop() is refused, queued before it or not: stop() waits only for the one running.
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const run = queue.then(() => { if (stopped) throw new PollerStopped(); return action(); });
    queue = run.catch(() => {});
    return run;
  }
  const account = (config: Config) => config.handle;
  function remember(state: State): void {
    status.assignments = Object.entries(state.rows).map(([id, row]) => ({ id, phase: row.phase, agentId: row.agentId, attempts: row.attempts, nextAttemptAt: row.nextAttemptAt }));
  }
  // The one place a market client is made, so the bid tab knows whether the key could be read.
  async function connect(config: Config): Promise<Market> {
    try {
      const market = await deps.market(config);
      bidKey = "ready";
      return market;
    } catch (error) {
      bidKey = error instanceof VaultLocked ? "locked" : "missing";
      bidResult = null;
      if (lastBids) bidsStale = true;
      throw error;
    }
  }
  // Reads the bid list without touching what is on show; publish() applies the outcome with the rows.
  async function readBids(config: Config, market: Market): Promise<BidRead> {
    if (!market.bids) return { saved: { at: Date.now(), bids: { bids: [], total: 0 } }, result: "ok", fresh: true };
    try {
      const saved = { at: Date.now(), bids: await market.bids() };
      bidsLoaded = true;
      await saveBids(store.root, account(config), saved).catch(() => {});
      return { saved, result: "ok", fresh: true };
    } catch (error) {
      // The first failure after a start falls back to the list the previous run saved.
      if (!bidsLoaded && !lastBids) lastBids = await loadBids(store.root, account(config));
      bidsLoaded = true;
      return { saved: lastBids, result: bidReadResult(error), fresh: false };
    }
  }
  async function open(config: Config, existingMarket?: Market): Promise<Worker> {
    if (!host) throw new HostUnavailable();
    const currentHost = host;
    const resolvedConfig = { ...config, model: await resolveModel(currentHost.providers, config.provider, config.model, store.root) };
    const market = existingMarket ?? await connect(config);
    return { market, agents: deps.agents(currentHost, store.root), config: resolvedConfig, deliverable: (id, round) => readDeliverable(store.root, id, round) };
  }
  // Reads without the lock: StateStore.write renames atomically, and this only decides a notification.
  async function noticePending(config: Config): Promise<void> {
    const oldest = await store.read(account(config)).then(oldestPending, () => null);
    const stale = oldest !== null && Date.now() - oldest > PENDING_NOTICE_MS;
    if (stale && !pendingNoticed) {
      await server.notifications.send({ title: "NEAR Market webhook", body: "webhook으로 받은 hire.created가 10분 넘게 처리되지 않았습니다. 호스트 연결이 없으면 NEAR Market 화면을 한 번 열어 주세요.", key: "webhook-pending", open: { type: "screen", screenId: "market" } }).catch(() => {});
    }
    pendingNoticed = stale;
  }

  async function publish(config: Config, current: Assignment[], read?: BidRead): Promise<void> {
    const state = await store.read(config.handle);
    const shown = read ? read.saved : lastBids;
    const next = projectJobs(current, shown?.bids ?? null, state, verifiedAgent());
    const currentHost = host;
    if (currentHost?.agents) {
      await Promise.all(next.jobs.map(async (job) => {
        if (!job.agentId) return;
        const agent = await currentHost.agents.ref(job.agentId).refresh().catch(() => null);
        job.workspaceId = agent?.agent.workspaceId ?? null;
      }));
      workspaceId = next.jobs.find((job) => job.workspaceId)?.workspaceId ?? workspaceId;
    }
    items = current;
    snapshot = next;
    if (read) {
      lastBids = read.saved;
      bidResult = read.result;
      bidsStale = !read.fresh && read.saved !== null;
    }
    connection = "connected";
  }

  function tick(): Promise<void> {
    if (stopped || busy) return ticking;
    ticking = poll();
    return ticking;
  }
  async function poll(): Promise<void> {
    busy = true;
    again = false;
    const manual = requested;
    requested = false;
    let delay = 300_000;
    try {
      const document = await settings.read();
      if (document.status !== "ready") { status.phase = "invalid-settings"; return; }
      const config: Config = document.values;
      delay = config.pollSeconds * 1000;
      if (!config.enabled && !manual) { status.phase = "disabled"; return; }
      if (config.webhookEnabled) await noticePending(config);
      // open() is the one place that checks the host and resolves the model and token from this config.
      const worker = config.enabled && !manual ? await open(config) : null;
      const market = worker?.market ?? await connect(config);
      // Read in parallel; a bid failure is recorded for the bid tab and the poll goes on.
      const [items, bidRead] = await Promise.all([market.assignments(), readBids(config, market)]);
      const processor = worker ?? (config.enabled ? await open(config, market).catch(() => null) : null);
      // One lock per assignment, so a webhook delivery waits for at most one assignment, not a whole poll.
      for (const item of items) {
        if (stopped) break;
        await serial(() => store.locked(async () => {
          const state = await store.read(account(config));
          const previous = state.rows[item.assignment.assignmentId];
          let changed = observeJob(item, state, previous);
          const save = async () => { await store.write(state); changed = false; };
          if (processor) await processAssignment({ item, state, config: processor.config, market, agents: processor.agents, save, deliverable: processor.deliverable, now: Date.now(), notice });
          if (changed) await save();
          remember(state);
        }));
      }
      const inProgress = new Set(items.filter((item) => item.assignment.status === "in_progress").map((item) => item.assignment.assignmentId));
      if (!stopped && processor) await serial(() => store.locked(async () => {
        const state = await store.read(account(config));
        const settled = settlePending(state, inProgress);
        if (settled.changed) await store.write(state);
        remember(state);
        settled.terminal.forEach(({ assignmentId, phase }) => announce(assignmentId, phase));
      }));
      if (stopped) return;
      // Only records read with this key in this poll count as evidence; a kept stale list does not.
      await binding.check(account(config), market, selfEvidence(items, bidRead.fresh ? bidRead.saved?.bids ?? null : null));
      if (!stopped) await publish(config, items, bidRead);
      status.lastPollAt = Date.now();
      failures = 0;
      status.phase = config.enabled ? "polling" : "disabled";
    } catch (error) {
      if (error instanceof PollerStopped) return;
      if (error instanceof HostUnavailable) { status.phase = "waiting-for-host"; return; }
      // Nothing was republished, so whatever bid list is on show is from an earlier poll.
      if (lastBids) bidsStale = true;
      if (error instanceof VaultLocked) connection = "vault-locked";
      else if (!(error instanceof ModelUnavailable)) connection = "poll-failed";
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
      if (again) delay = 0;
      if (!stopped) { status.nextPollAt = Date.now() + delay; timer = setTimeout(() => { void tick(); }, delay); }
    }
  }
  function wake(): void {
    if (timer) clearTimeout(timer);
    // A wake during a tick reruns it right after, so a host arriving mid-tick is not missed.
    if (busy) again = true;
    else if (!stopped) void tick();
  }
  // The first host seen wakes the tick, so a pending webhook hire does not wait a whole poll interval.
  function adopt(value: Host): void { const first = host === null; host = value; if (first) wake(); }
  const unsubscribe = settings.subscribe(() => wake());
  const off = [
    server.addHook("agent.turn.before", async (_event, context) => { adopt(context.paseo); }),
    server.addHook("agent.turn.after", async (event, context) => {
      adopt(context.paseo);
      if (stopped) return;
      // Read after any in-flight creation saves its agent id and active phase.
      const assignmentId = await serial(async () => {
        const document = await settings.read();
        if (document.status !== "ready" || !document.values.enabled) return undefined;
        const state = await store.read(account(document.values));
        return Object.entries(state.rows).find(([, row]) => row.phase === "active" && row.agentId === event.agent.id)?.[0];
      }).catch((error: unknown) => { if (error instanceof PollerStopped) return undefined; throw error; });
      if (!assignmentId || stopped) return;
      const snapshot = await context.paseo.agents.ref(event.agent.id).refresh().catch(() => null);
      if (snapshot?.agent.labels["near-market.assignment"] !== assignmentId || stopped) return;
      if (busy) { wake(); return; }
      // Duplicate turn hooks and nearby worker finishes share one immediate poll.
      if (turnTimer) clearTimeout(turnTimer);
      turnTimer = setTimeout(() => { turnTimer = undefined; wake(); }, 100);
    }),
  ];
  void tick();
  return {
    settings,
    async deliver(config: Config, delivery: Delivery): Promise<DeliveryResult> {
      const result = await serial(() => store.locked(async () => {
        const state = await store.read(account(config));
        try { return await deliverEvent({ state, save: () => store.write(state), now: Date.now(), pollingEnabled: config.enabled, open: () => open(config), notice }, delivery); }
        finally { remember(state); }
      }));
      // Woken after the lock is released, so the tick does not wait on this delivery.
      if (result.kind === "done" && result.wake && !stopped) wake();
      return result;
    },
    remember: adopt,
    announce,
    status() { return status; },
    /** The key's identity binding as last checked in this process; null until the first check. */
    binding(): BindingRecord | null { return binding.current(); },
    /** Whether a market client uses the key the binding was checked with; compared in memory only. */
    sameCredential(market: Market): boolean { return binding.sameCredential(market); },
    query() {
      if (requested || stopped) return;
      requested = true;
      wake();
    },
    dashboard(config: Config): ProfileStatus {
      const record = binding.current();
      const verified = record?.status === "verified";
      const bidScope: BidScope = {
        scope: "agent", principal: verified ? "verified" : "needs-check", handle: verified ? record.handle : null,
        principalReason: record?.reason ?? null, result: bidResult, key: bidKey,
        lastSuccessAt: lastBids?.at ?? null, stale: bidsStale,
      };
      return { ...status, ...snapshot, handle: config.handle, category: config.category ?? "", connection, querying: busy || requested,
        nextPollAt: config.enabled ? status.nextPollAt : null, workspaceId, bidScope };
    },
    async browserWorkspace(): Promise<string | null> {
      if (workspaceId) return workspaceId;
      if (!host) return null;
      await mkdir(store.root, { recursive: true, mode: 0o700 });
      workspaceId = (await host.workspaces.open(store.root)).id;
      return workspaceId;
    },
    async rework(config: Config, id: string): Promise<boolean> {
      if (reworking.has(id)) return false;
      reworking.add(id);
      try { return await rework(config, id); }
      finally { reworking.delete(id); }
    },
    /** Resolves once the in-flight tick and the state write in progress finish, or after STOP_WAIT_MS; repeat calls share it. */
    stop(): Promise<void> {
      if (stopping) return stopping;
      stopped = true; if (timer) clearTimeout(timer); if (turnTimer) clearTimeout(turnTimer); unsubscribe(); off.forEach((cleanup) => cleanup());
      let cap: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => { cap = setTimeout(resolve, STOP_WAIT_MS); });
      // The queue is read after the tick ends, so it includes the tick's last serial write.
      stopping = Promise.race([ticking.then(() => queue), timeout]).then(() => {}).finally(() => clearTimeout(cap));
      return stopping;
    },
  };

  async function rework(config: Config, id: string): Promise<boolean> {
    const worker = await open(config);
    const item = (await worker.market.assignments()).find(({ assignment }) => assignment.assignmentId === id);
    if (!item || item.assignment.status !== "in_progress") return false;
    const started = await serial(() => store.locked(async () => {
      const state = await store.read(account(config));
      const row = state.rows[id];
      if (row?.phase !== "blocked" && row?.phase !== "uncertain") return false;
      const previous = JSON.stringify(row);
      await processAssignment({ item, state, config: worker.config, market: worker.market, agents: worker.agents, save: () => store.write(state), deliverable: worker.deliverable, now: Date.now(), notice, manual: true });
      remember(state);
      return JSON.stringify(state.rows[id]) !== previous;
    }));
    if (started && items && !busy) await publish(config, items);
    return started;
  }
}
