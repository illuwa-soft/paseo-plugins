import { configuredProfiles, type Config, type Settings } from "../../shared/contracts";
import type { Economics, EconomicsSnapshot, JobInputsEdit, MyselfEdit, OperatorInputsDocument } from "../../shared/economics";
import { RECOMMENDATION_POLICY, type Evaluation, type ProfileRecommendations, type RunMeta } from "../../shared/recommendation";
import { MarketClient, readToken, VaultLocked, type BoardSource } from "../market-client";
import { canonical, sha256 } from "./canonical";
import { collectBoard, runJobs, type BoardRun } from "./collect";
import { evaluate, type Workload } from "./engine";
import { InputStore, type SaveResult } from "./inputs";
import { recommendationRoot, RunStore, type StoredRun } from "./store";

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
  /** The rate and capacity settings document; a run stores a snapshot of it. Absent means none. */
  economics?: { read(): Promise<{ status: string; values?: Economics }> };
  /**
   * The agent's pending bids and confirmed assignments as the assignment poller last read them.
   * Absent or failing, every capacity gate holds.
   */
  workload?(handle: string): Promise<Workload | null>;
}

/** The settings values as a run snapshot with their hash, or null when the document is not ready. */
export async function economicsSnapshotOf(source: RecommendationDeps["economics"]): Promise<EconomicsSnapshot | null> {
  const document = await source?.read().catch(() => null);
  if (document?.status !== "ready" || !document.values) return null;
  const { hourlyRate, costTableVersion, rates, availableHours, containerLimit } = document.values;
  const values = { hourlyRate, costTableVersion, rates, availableHours, containerLimit };
  return { ...values, sha256: sha256(canonical(values)) };
}

export const defaultDeps: RecommendationDeps = {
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

function meta(run: StoredRun): RunMeta {
  return {
    runId: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt, caller: run.caller, complete: run.complete,
    partialReasons: run.partialReasons, contentHash: run.contentHash, policyVersion: run.policyVersion, gateTableVersion: run.gateTableVersion,
    costTableVersion: run.costTableVersion, criteria: run.criteria, economics: run.economics ?? null,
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
        const economics = await economicsSnapshotOf(deps.economics);
        const latest = await store.latest().catch(() => null);
        // New rate settings are a new run too, so a stored run always names the values it was evaluated with.
        if (latest?.contentHash !== collected.contentHash || (latest.economics?.sha256 ?? null) !== (economics?.sha256 ?? null)) {
          await store.save({ ...collected, economics });
        }
        profile.error = null;
      } catch { profile.error = "store-failed"; }
    })().finally(() => { profile.inFlight = null; });
    profile.inFlight = run;
    return run;
  }

  async function view(profile: Profile): Promise<ProfileRecommendations> {
    const root = deps.root(profile.config.handle);
    const run = await new RunStore(root).latest().catch(() => null);
    const inputs = await new InputStore(root).latest().catch(() => null);
    const workload = await deps.workload?.(profile.config.handle).catch(() => null) ?? null;
    let evaluation: Evaluation | null = null;
    if (run) {
      // Deadlines are judged at read time, to the minute, so a cached evaluation never outlives a passed deadline by more.
      const evaluatedAt = new Date(Math.floor(deps.now().getTime() / 60_000) * 60_000).toISOString();
      const key = `${run.runId}:${run.contentHash}:${evaluatedAt}:${inputs?.revision ?? 0}:${sha256(canonical(workload))}`;
      if (profile.cache?.key !== key) {
        // The criteria snapshot arrives in a later ticket; judgments come from the stored operator inputs.
        profile.cache = { key, evaluation: evaluate({ run, evaluatedAt, criteria: run.criteria, economics: run.economics ?? null, workload, ...engineInputs(inputs), policy: RECOMMENDATION_POLICY }) };
      }
      evaluation = profile.cache.evaluation;
    }
    return { handle: profile.config.handle, refreshing: profile.inFlight !== null, lastCheckedAt: profile.lastCheckedAt ?? run?.finishedAt ?? null,
      error: profile.error, run: run ? meta(run) : null, evaluation, inputs };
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
    /**
     * Stores one job's inputs and/or the Myself list as the next revision of the profile's inputs.
     * It reads and writes plugin-data only; nothing here talks to the market.
     */
    async saveInputs(request: { handle: string; baseRevision: number; job?: { jobId: string; inputs: JobInputsEdit } | undefined; myself?: MyselfEdit | undefined }):
      Promise<SaveResult | { status: "unknown-profile" }> {
      const profile = (await sync()).find(({ config }) => config.handle === request.handle);
      if (!profile) return { status: "unknown-profile" };
      const result = await new InputStore(deps.root(profile.config.handle), deps.now).save(request);
      if (result.status === "saved") profile.cache = null;
      return result;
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

/** A stored inputs revision as the engine's inputs and judgments; no revision gives the empty input. */
export function engineInputs(document: OperatorInputsDocument | null) {
  if (!document) return { inputs: { revision: null }, judgments: {} };
  return {
    inputs: { revision: String(document.revision), jobs: document.jobs, myself: document.myself },
    judgments: Object.fromEntries(Object.entries(document.jobs).map(([jobId, job]) => [jobId, job.judgments])),
  };
}
