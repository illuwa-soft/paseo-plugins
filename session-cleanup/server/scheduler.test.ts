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
});
