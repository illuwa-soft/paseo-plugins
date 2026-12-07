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

  function remember(preview: Preview) {
    cached = { preview, at: now().getTime() };
    return preview;
  }

  async function preview(refresh: boolean): Promise<Preview> {
    if (!refresh && cached && now().getTime() - cached.at < PREVIEW_MAX_AGE_MS) return cached.preview;
    previewing ??= deps
      .readSettings()
      .then((settings) => plan(settings))
      .then((explain) => remember(buildPreview(explain)))
      .finally(() => {
        previewing = null;
      });
    return previewing;
  }

  /** One cleanup run. Preview mode plans and records only; execute mode also acts. */
  async function run(trigger: HistoryEntry["trigger"]): Promise<HistoryEntry> {
    const startedAt = now();
    const settings = await deps.readSettings();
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
      const release = await lock();
      if (!release) {
        return finish({ outcome: "locked", error: `이미 실행 중입니다: ${lockPath()}`, counts: null, actions: [] });
      }
      try {
        const result = remember(buildPreview(await plan(settings)));
        if (settings.mode !== "execute") {
          return finish({
            outcome: "ok",
            error: null,
            counts: result.counts,
            actions: result.actions.map((action) => ({ ...action, ok: null })),
          });
        }
        const done = await execute(result.actions, { stateDir });
        await mkdir(stateDir, { recursive: true });
        const stamp = startedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        await writeFile(join(stateDir, `${stamp}.md`), renderReport(startedAt, done)).catch(() => undefined);
        cached = null;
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
  };
}

/** Settings as the planner should see them; an unreadable document falls back to preview. */
export function settingsOrDefault(state: { status: string; values?: CleanupSettings }): CleanupSettings {
  return state.status === "ready" && state.values ? state.values : DEFAULT_SETTINGS;
}
