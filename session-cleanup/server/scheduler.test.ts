import { describe, expect, it } from "vitest";
import { createScheduler, nextBoundary } from "./scheduler";

const at = (iso: string) => new Date(iso).getTime();

describe("nextBoundary", () => {
  it("lands on the next top of the hour for 60 minutes", () => {
    expect(new Date(nextBoundary(at("2026-12-07T04:31:10Z"), 60)).toISOString()).toBe("2026-12-07T05:00:00.000Z");
  });
  it("is strictly after an exact boundary", () => {
    expect(new Date(nextBoundary(at("2026-12-07T05:00:00Z"), 60)).toISOString()).toBe("2026-12-07T06:00:00.000Z");
  });
  it("follows shorter intervals", () => {
    expect(new Date(nextBoundary(at("2026-12-07T05:07:00Z"), 15)).toISOString()).toBe("2026-12-07T05:15:00.000Z");
  });
});

describe("createScheduler", () => {
  it("re-arms after each tick and never fires one boundary twice", async () => {
    let clock = at("2026-12-07T04:59:00Z");
    const timers: { fn: () => void; ms: number }[] = [];
    const ticks: number[] = [];
    const scheduler = createScheduler({
      intervalMinutes: async () => 60,
      tick: async () => {
        ticks.push(clock);
      },
      now: () => clock,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    await scheduler.rearm();
    expect(new Date(scheduler.nextRunAt()!).toISOString()).toBe("2026-12-07T05:00:00.000Z");
    // The timer wakes 5 ms early: the next boundary must still be 06:00, not 05:00 again.
    clock = at("2026-12-07T05:00:00Z") - 5;
    timers.at(-1)!.fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(new Date(scheduler.nextRunAt()!).toISOString()).toBe("2026-12-07T06:00:00.000Z");
    expect(ticks).toHaveLength(1);
    scheduler.stop();
    expect(scheduler.nextRunAt()).toBeNull();
  });

  function fakeTimers(start: string) {
    const state = { clock: at(start), timers: [] as { fn: () => void; ms: number }[] };
    return {
      state,
      now: () => state.clock,
      setTimer: (fn: () => void, ms: number) => {
        state.timers.push({ fn, ms });
        return state.timers.length;
      },
      clearTimer: () => undefined,
    };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("keeps scheduling on the fallback interval when the interval read rejects", async () => {
    const timers = fakeTimers("2026-12-07T04:59:00Z");
    const ticks: number[] = [];
    let fail = false;
    const scheduler = createScheduler({
      intervalMinutes: async () => {
        if (fail) throw new Error("settings unreadable");
        return 15;
      },
      fallbackMinutes: 60,
      tick: async () => {
        ticks.push(timers.state.clock);
      },
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    fail = true;
    await scheduler.rearm();
    expect(new Date(scheduler.nextRunAt()!).toISOString()).toBe("2026-12-07T05:00:00.000Z");
    timers.state.clock = at("2026-12-07T05:00:00Z");
    timers.state.timers.at(-1)!.fn();
    await flush();
    expect(ticks).toHaveLength(1);
    expect(new Date(scheduler.nextRunAt()!).toISOString()).toBe("2026-12-07T06:00:00.000Z");
    scheduler.stop();
  });

  it("runs no tick and arms nothing after stop", async () => {
    const timers = fakeTimers("2026-12-07T04:59:00Z");
    const ticks: number[] = [];
    let release: () => void = () => undefined;
    const slow = new Promise<number>((resolve) => {
      release = () => resolve(60);
    });
    let calls = 0;
    const scheduler = createScheduler({
      intervalMinutes: async () => (calls++ === 0 ? 60 : slow),
      tick: async () => {
        ticks.push(timers.state.clock);
      },
      now: timers.now,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await scheduler.rearm();
    // The timer fires, re-arm is still waiting on settings, and the plugin stops meanwhile.
    timers.state.clock = at("2026-12-07T05:00:00Z");
    timers.state.timers.at(-1)!.fn();
    scheduler.stop();
    release();
    await flush();
    expect(ticks).toEqual([]);
    expect(timers.state.timers).toHaveLength(1);
    expect(scheduler.nextRunAt()).toBeNull();
    // A timer callback that still fires after stop does nothing either.
    timers.state.timers[0]!.fn();
    await flush();
    expect(ticks).toEqual([]);
  });
});
