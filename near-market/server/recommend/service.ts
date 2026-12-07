import { configuredProfiles, type Config, type Settings } from "../../shared/contracts";
import { RECOMMENDATION_POLICY, type Evaluation, type ProfileRecommendations, type RunMeta } from "../../shared/recommendation";
import { MarketClient, readToken, VaultLocked, type BoardSource } from "../market-client";
import { collectBoard, runJobs, type BoardRun } from "./collect";
import { evaluate } from "./engine";
import { recommendationRoot, RunStore } from "./store";

type SettingsDocument = { status: string; values?: Settings };
export interface RecommendationSettings {
  read(): Promise<SettingsDocument>;
  subscribe(listener: (document: SettingsDocument) => unknown): () => void;
}

export interface RecommendationDeps {
  /** A read-only board reader for the profile; the default reads the profile's agent token. */
  board(config: Config): Promise<BoardSource>;
  root(handle: string): string;
  now(): Date;
}

const defaultDeps: RecommendationDeps = {
  board: async (config) => new MarketClient(await readToken(config)),
  root: recommendationRoot,
  now: () => new Date(),
};

interface Profile {
  config: Config;
  timer: ReturnType<typeof setTimeout> | undefined;
  inFlight: Promise<void> | null;
  lastCheckedAt: string | null;
  error: ProfileRecommendations["error"];
  cache: { key: string; evaluation: Evaluation } | null;
}

function meta(run: BoardRun): RunMeta {
  return {
    runId: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt, caller: run.caller, complete: run.complete,
    partialReasons: run.partialReasons, contentHash: run.contentHash, policyVersion: run.policyVersion, gateTableVersion: run.gateTableVersion,
    costTableVersion: run.costTableVersion, criteria: run.criteria,
    pages: run.pages.map(({ body: _body, ...page }) => page), jobs: runJobs(run).length,
  };
}

/**
 * Board collection and recommendation reads, one 15-minute timer per enabled profile. It runs apart
 * from the assignment poller: it has its own timers and directory and never takes the state lock.
 */
export function startRecommendations(settings: RecommendationSettings, deps: RecommendationDeps = defaultDeps) {
  const profiles = new Map<string, Profile>();
  let stopped = false;

  function schedule(profile: Profile, delay: number): void {
    if (profile.timer) clearTimeout(profile.timer);
    profile.timer = undefined;
    if (stopped || !profile.config.enabled) return;
    profile.timer = setTimeout(() => {
      profile.timer = undefined;
      void refresh(profile).finally(() => schedule(profile, RECOMMENDATION_POLICY.refreshMs));
    }, delay);
  }

  async function sync(): Promise<Profile[]> {
    const document = await settings.read();
    const configs = document.status === "ready" && document.values ? configuredProfiles(document.values) : [];
    for (const [handle, profile] of profiles) {
      if (configs.some((config) => config.handle === handle)) continue;
      if (profile.timer) clearTimeout(profile.timer);
      profiles.delete(handle);
    }
    return configs.map((config) => {
      const existing = profiles.get(config.handle);
      if (existing) {
        const wasEnabled = existing.config.enabled;
        existing.config = config;
        if (!config.enabled || !wasEnabled) schedule(existing, 0);
        return existing;
      }
      const created: Profile = { config, timer: undefined, inFlight: null, lastCheckedAt: null, error: null, cache: null };
      profiles.set(config.handle, created);
      schedule(created, 0);
      return created;
    });
  }

  function refresh(profile: Profile): Promise<void> {
    if (profile.inFlight) return profile.inFlight;
    const run = (async () => {
      const store = new RunStore(deps.root(profile.config.handle), RECOMMENDATION_POLICY.maxStoredRuns, deps.now);
      let collected: BoardRun;
      try { collected = await collectBoard(await deps.board(profile.config), { now: deps.now }); }
      catch (error) { profile.error = error instanceof VaultLocked ? "vault-locked" : "collect-failed"; return; }
      profile.lastCheckedAt = collected.finishedAt;
      // A run with no page read keeps the previous run on show instead of replacing it with nothing.
      if (!collected.pages.some((page) => page.status === 200)) { profile.error = "collect-failed"; return; }
      try {
        const latest = await store.latest().catch(() => null);
        if (latest?.contentHash !== collected.contentHash) await store.save(collected);
        profile.error = null;
      } catch { profile.error = "store-failed"; }
    })().finally(() => { profile.inFlight = null; });
    profile.inFlight = run;
    return run;
  }

  async function view(profile: Profile): Promise<ProfileRecommendations> {
    const run = await new RunStore(deps.root(profile.config.handle)).latest().catch(() => null);
    let evaluation: Evaluation | null = null;
    if (run) {
      // Deadlines are judged at read time, to the minute, so a cached evaluation never outlives a passed deadline by more.
      const evaluatedAt = new Date(Math.floor(deps.now().getTime() / 60_000) * 60_000).toISOString();
      const key = `${run.runId}:${run.contentHash}:${evaluatedAt}`;
      if (profile.cache?.key !== key) {
        // Operator inputs, stored judgments and the criteria snapshot arrive in later tickets.
        profile.cache = { key, evaluation: evaluate({ run, evaluatedAt, criteria: run.criteria, inputs: { revision: null }, judgments: {}, policy: RECOMMENDATION_POLICY }) };
      }
      evaluation = profile.cache.evaluation;
    }
    return { handle: profile.config.handle, refreshing: profile.inFlight !== null, lastCheckedAt: profile.lastCheckedAt ?? run?.finishedAt ?? null,
      error: profile.error, run: run ? meta(run) : null, evaluation };
  }

  const unsubscribe = settings.subscribe(() => { void sync().catch(() => {}); });
  void sync().catch(() => {});

  return {
    /** Stored recommendations; `refresh` starts a board run for the selected profiles without waiting for it. */
    async read(query: { handle?: string | undefined; refresh?: boolean | undefined } = {}): Promise<{ profiles: ProfileRecommendations[] }> {
      const selected = (await sync()).filter(({ config }) => !query.handle || config.handle === query.handle);
      if (query.refresh) selected.forEach((profile) => { void refresh(profile); });
      return { profiles: await Promise.all(selected.map(view)) };
    },
    /** Runs one collection for a profile and waits for it; the timer and `read({ refresh })` use the same path. */
    async refresh(handle: string): Promise<void> {
      const profile = (await sync()).find(({ config }) => config.handle === handle);
      if (profile) await refresh(profile);
    },
    stop(): void {
      stopped = true;
      unsubscribe();
      for (const profile of profiles.values()) if (profile.timer) clearTimeout(profile.timer);
      profiles.clear();
    },
  };
}
