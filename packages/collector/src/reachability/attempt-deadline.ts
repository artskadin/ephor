import type { ReachabilityDeadline } from "@ephorate/core";
import { scheduleExpiry } from "../scheduling/clock";

/** One monotonic clock and cancellation signal per attempt, not per request. */
export class AttemptDeadline implements ReachabilityDeadline {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly expiresAt: number;
  private readonly cancelTimer: () => void;

  constructor(timeoutMs: number) {
    this.expiresAt = performance.now() + timeoutMs;
    this.cancelTimer = scheduleExpiry(this.expiresAt, () => this.expire());
  }

  remainingMs(): number {
    return Math.max(0, this.expiresAt - performance.now());
  }

  // A provider that ignores cancellation must not hold the scheduler slot.
  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.throwIfExpired();
    const aborted = Promise.withResolvers<never>();
    const reject = () => aborted.reject(this.signal.reason);
    this.signal.addEventListener("abort", reject, { once: true });
    try {
      const result = await Promise.race([aborted.promise, operation()]);
      this.throwIfExpired();
      return result;
    } finally {
      this.signal.removeEventListener("abort", reject);
    }
  }

  dispose(): void {
    this.cancelTimer();
  }

  throwIfExpired(): void {
    if (this.remainingMs() === 0) this.expire();
    this.signal.throwIfAborted();
  }

  private expire(): void {
    this.controller.abort(
      new DOMException("Reachability attempt timed out", "TimeoutError"),
    );
  }
}
