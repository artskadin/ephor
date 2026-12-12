import { setTimeout as timerAfter } from "node:timers/promises";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

/** Rejects at once, timer cleared, when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return timerAfter(ms, undefined, signal ? { signal } : {});
}

/** A cancellable deadline on the monotonic performance.now() clock. */
export function scheduleExpiry(
  expiresAt: number,
  expire: () => void,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  function schedule(): void {
    const remaining = expiresAt - performance.now();
    if (remaining <= 0) {
      expire();
      return;
    }
    // Node turns an overflowing timer into a one-millisecond timer.
    timer = setTimeout(schedule, Math.min(2_147_483_647, Math.ceil(remaining)));
  }
  schedule();
  return () => clearTimeout(timer);
}

export class FakeClock implements Clock {
  constructor(private current = 0) {}

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}
