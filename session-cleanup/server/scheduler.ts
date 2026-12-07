/**
 * The first boundary strictly after `after`. Boundaries are multiples of the interval since the
 * Unix epoch, so 60 minutes lands on the top of every hour (Asia/Seoul is a whole-hour offset).
 */
export function nextBoundary(after: number, intervalMinutes: number): number {
  const step = Math.max(1, Math.round(intervalMinutes)) * 60_000;
  return (Math.floor(after / step) + 1) * step;
}

export type Scheduler = {
  /** Re-reads the interval and arms the timer for the next boundary. */
  rearm(): Promise<void>;
  nextRunAt(): number | null;
  stop(): void;
};

/**
 * One timer at a time. Each tick re-arms before running, so a slow run never shifts the grid,
 * and a boundary is never fired twice even when the timer wakes a little early.
 */
export function createScheduler(options: {
  intervalMinutes: () => Promise<number>;
  /** Used when `intervalMinutes` rejects, so a broken settings read never stops the schedule. */
  fallbackMinutes?: number;
  tick: () => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}): Scheduler {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  let handle: unknown = null;
  let armedFor: number | null = null;
  let lastFired = 0;
  let stopped = false;

  async function readInterval(): Promise<number> {
    try {
      return await options.intervalMinutes();
    } catch (error) {
      const fallback = options.fallbackMinutes ?? 60;
      console.error(`[session-cleanup] interval read failed, using ${fallback} min: ${String(error)}`);
      return fallback;
    }
  }

  async function rearm() {
    if (stopped) return;
    const interval = await readInterval();
    if (stopped) return;
    if (handle !== null) clearTimer(handle);
    const at = nextBoundary(Math.max(now(), lastFired), interval);
    armedFor = at;
    handle = setTimer(() => {
      handle = null;
      lastFired = at;
      if (stopped) return;
      void rearm()
        .catch((error) => console.error(`[session-cleanup] re-arm failed: ${String(error)}`))
        .then(() => {
          if (stopped) return;
          return options.tick();
        })
        .catch((error) => console.error(`[session-cleanup] scheduled run failed: ${String(error)}`));
    }, Math.max(0, at - now()));
  }

  return {
    rearm,
    nextRunAt: () => armedFor,
    stop() {
      stopped = true;
      if (handle !== null) clearTimer(handle);
      handle = null;
      armedFor = null;
    },
  };
}
