import { describe, expect, it, vi } from "vitest";
import { scheduleExpiry, sleep, systemClock } from "../clock";

describe("scheduleExpiry", () => {
  it("rearms a long deadline and lets the caller cancel the next timer", () => {
    vi.useFakeTimers();
    try {
      const expire = vi.fn();
      const duration = 25 * 86_400_000;
      const at = performance.now() + duration;
      const cancel = scheduleExpiry(at, expire);
      scheduleExpiry(at, expire);
      vi.advanceTimersByTime(duration - 1);
      expect(expire).not.toHaveBeenCalled();
      cancel();
      vi.advanceTimersByTime(1);
      expect(expire).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("systemClock", () => {
  it("reads the wall clock in milliseconds", () => {
    const before = Date.now();
    const read = systemClock.now();

    expect(read).toBeGreaterThanOrEqual(before);
    expect(read).toBeLessThanOrEqual(Date.now());
  });
});

describe("sleep", () => {
  it("resolves no earlier than asked", async () => {
    const before = performance.now();

    await sleep(20);

    // Node rounds timers to whole milliseconds, so a timer may fire up to
    // one millisecond before a sub-millisecond clock says it should.
    expect(performance.now() - before).toBeGreaterThanOrEqual(19);
  });

  // The losing side of a race must not keep its timer: a check that took
  // three seconds would otherwise leave a four-minute handle in the loop.
  it("gives up at once when aborted, rejecting rather than resolving", async () => {
    const controller = new AbortController();
    const before = performance.now();
    const sleeping = sleep(60_000, controller.signal);

    controller.abort();

    await expect(sleeping).rejects.toThrow(/abort/i);
    expect(performance.now() - before).toBeLessThan(1000);
  });

  it("does not resolve synchronously", async () => {
    let done = false;
    const sleeping = sleep(1).then(() => {
      done = true;
    });

    await Promise.resolve();
    expect(done).toBe(false);

    await sleeping;
    expect(done).toBe(true);
  });
});
