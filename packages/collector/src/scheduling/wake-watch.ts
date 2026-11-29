import type { Clock } from "./clock";

// A missing tick alone cannot distinguish a pause from a wall-clock jump.
const TICK_MS = 1000;
export const WAKE_GAP_MS = 5000;

interface WakeWatchOptions {
  clock: Clock;
  onWake?: ((gapMs: number) => void) | undefined;
  onTick?: ((nowMs: number, gapFromMs?: number) => void) | undefined;
}

/** When the collector last came back: its start, or a wake after a gap. */
export class WakeWatch {
  private timer?: NodeJS.Timeout | undefined;
  private lastTickMs: number;
  private awakeSinceMs: number;

  constructor(private readonly options: WakeWatchOptions) {
    this.lastTickMs = options.clock.now();
    this.awakeSinceMs = this.lastTickMs;
  }

  start(): void {
    if (this.timer) return;
    this.lastTickMs = this.options.clock.now();
    this.awakeSinceMs = this.lastTickMs;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(): void {
    const now = this.options.clock.now();
    const previous = this.lastTickMs;
    const gapMs = now - previous;
    const gapFromMs = gapMs > WAKE_GAP_MS ? previous : undefined;
    this.lastTickMs = now;

    if (gapFromMs !== undefined) {
      this.awakeSinceMs = now;
      this.options.onWake?.(gapMs);
    }
    this.options.onTick?.(now, gapFromMs);
  }

  /** Epoch milliseconds. */
  get awakeSince(): number {
    return this.awakeSinceMs;
  }
}
