import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HistoryEntry, Preview } from "../shared/contracts";
import { type CleanupSettings, DEFAULT_SETTINGS } from "../shared/settings";
import { executeActions, renderReport } from "./execute";
import { appendHistory, readHistory } from "./history";
import { acquireLock } from "./lock";
import { dataDir, legacyStateDir, lockPath } from "./paths";
import { type Explain, runPlanner } from "./planner";
import { buildPreview } from "./tree";

/** A cached plan younger than this answers `preview({ refresh: false })` (the badges). */
export const PREVIEW_MAX_AGE_MS = 15 * 60_000;

export type ServiceDeps = {
  readSettings: () => Promise<CleanupSettings>;
  plan?: (settings: CleanupSettings) => Promise<Explain>;
  execute?: typeof executeActions;
  lock?: () => Promise<(() => Promise<void>) | null>;
  historyPath?: string;
  stateDir?: string;
  now?: () => Date;
};

export type Service = ReturnType<typeof createService>;

export function createService(deps: ServiceDeps) {
  const plan = deps.plan ?? runPlanner;
  const execute = deps.execute ?? executeActions;
  const lock = deps.lock ?? (() => acquireLock(lockPath()));
  const historyPath = deps.historyPath ?? join(dataDir(), "history.jsonl");
  const stateDir = deps.stateDir ?? legacyStateDir();
  const now = deps.now ?? (() => new Date());
  let cached: { preview: Preview; at: number } | null = null;
  let previewing: Promise<Preview> | null = null;
  let running = false;
  // Bumped whenever an execute run changes the world; a plan computed before it is never cached.
  let generation = 0;

  /** Settings, or the defaults (preview mode) when the document cannot be read at all. */
  async function readSettings(): Promise<CleanupSettings> {
    try {
      return await deps.readSettings();
    } catch (error) {
      console.error(`[session-cleanup] settings read failed, using defaults (preview): ${String(error)}`);
      return DEFAULT_SETTINGS;
    }
  }

  function remember(preview: Preview, startedIn: number) {
    if (startedIn === generation) cached = { preview, at: now().getTime() };
    return preview;
  }

  function invalidate() {
    generation += 1;
    cached = null;
    previewing = null;
  }

  async function preview(refresh: boolean): Promise<Preview> {
    if (!refresh && cached && now().getTime() - cached.at < PREVIEW_MAX_AGE_MS) return cached.preview;
    if (previewing) return previewing;
    const startedIn = generation;
    const current: Promise<Preview> = readSettings()
      .then((settings) => plan(settings))
      .then((explain) => remember(buildPreview(explain), startedIn))
      .finally(() => {
        if (previewing === current) previewing = null;
      });
    previewing = current;
    return current;
  }

  /** One cleanup run. Preview mode plans and records only; execute mode also acts. */
  async function run(trigger: HistoryEntry["trigger"]): Promise<HistoryEntry> {
    const startedAt = now();
    const settings = await readSettings();
    const base = {
      id: randomUUID(),
      startedAt: startedAt.toISOString(),
      trigger,
      mode: settings.mode,
    } as const;
    const finish = async (rest: Omit<HistoryEntry, keyof typeof base | "finishedAt">) => {
      const entry: HistoryEntry = { ...base, finishedAt: now().toISOString(), ...rest };
      await appendHistory(historyPath, entry).catch((error) =>
        console.error(`[session-cleanup] history write failed: ${String(error)}`),
      );
      return entry;
    };
    if (running) return finish({ outcome: "locked", error: "이미 실행 중입니다 (플러그인)", counts: null, actions: [] });
    running = true;
    try {
      // Only execute mode archives, so only it takes run.lock; a read-only preview must
      // never make run.sh skip a real cleanup.
      const release = settings.mode === "execute" ? await lock() : async () => undefined;
      if (!release) {
        return finish({ outcome: "locked", error: `이미 실행 중입니다: ${lockPath()}`, counts: null, actions: [] });
      }
      try {
        const startedIn = generation;
        const result = remember(buildPreview(await plan(settings)), startedIn);
        if (settings.mode !== "execute") {
          return finish({
            outcome: "ok",
            error: null,
            counts: result.counts,
            actions: result.actions.map((action) => ({ ...action, ok: null })),
          });
        }
        // Invalidate on both sides: a preview started during the run must not be cached either.
        invalidate();
        const done = await execute(result.actions, { stateDir }).finally(invalidate);
        await mkdir(stateDir, { recursive: true });
        const stamp = startedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        await writeFile(join(stateDir, `${stamp}.md`), renderReport(startedAt, done)).catch(() => undefined);
        return finish({
          outcome: done.every((action) => action.ok) ? "ok" : "partial",
          error: null,
          counts: result.counts,
          actions: done,
        });
      } finally {
        await release();
      }
    } catch (error) {
      return finish({ outcome: "error", error: String(error).slice(0, 1000), counts: null, actions: [] });
    } finally {
      running = false;
    }
  }

  return {
    preview,
    run,
    history: (limit: number) => readHistory(historyPath, limit),
    isRunning: () => running,
    /** Settings with the same fallback the runs use. */
    settings: readSettings,
  };
}

/** Settings as the planner should see them; an unreadable document falls back to preview. */
export function settingsOrDefault(state: { status: string; values?: CleanupSettings }): CleanupSettings {
  return state.status === "ready" && state.values ? state.values : DEFAULT_SETTINGS;
}
