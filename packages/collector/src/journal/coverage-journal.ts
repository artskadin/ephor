import type { CoverageGap, Logger, Storage } from "@ephorate/core";
import { WAKE_GAP_MS } from "../scheduling/wake-watch";

const CHECKPOINT_MS = 30_000;
const RESTART_GAP_MS = CHECKPOINT_MS + WAKE_GAP_MS;

export class CoverageJournal {
  private lastTickMs?: number | undefined;
  private lastSavedMs?: number | undefined;
  private lastAttemptMs?: number | undefined;
  private startupMs?: number | undefined;
  private readonly gaps: CoverageGap[] = [];
  private saving?: Promise<void> | undefined;

  constructor(
    private readonly storage: Pick<Storage, "checkpointCoverage">,
    private readonly logger: Logger,
  ) {}

  start(atMs: number): Promise<void> {
    this.startupMs = atMs;
    this.lastTickMs = atMs;
    return this.flush();
  }

  tick(atMs: number, gapFromMs?: number): void {
    if (this.lastTickMs === undefined) return;
    if (gapFromMs !== undefined)
      this.gaps.push({ fromMs: gapFromMs, toMs: atMs });
    this.lastTickMs = atMs;
    const sinceAttempt = atMs - (this.lastAttemptMs ?? atMs);
    if (
      gapFromMs !== undefined ||
      sinceAttempt < 0 ||
      sinceAttempt >= CHECKPOINT_MS
    )
      void this.flush();
  }

  async stop(): Promise<void> {
    if (this.saving) await this.saving;
    await this.flush();
  }

  private flush(): Promise<void> {
    const atMs = this.lastTickMs;
    if (atMs === undefined) return Promise.resolve();
    const gaps = this.gaps.slice();
    this.saving ??= this.save(atMs, gaps).finally(() => {
      this.saving = undefined;
    });
    return this.saving;
  }

  private async save(atMs: number, gaps: CoverageGap[]): Promise<void> {
    this.lastAttemptMs = atMs;
    try {
      if (this.startupMs !== undefined) {
        const startupMs = this.startupMs;
        await this.storage.checkpointCoverage({
          kind: "startup",
          atMs: startupMs,
          gapAfterMs: RESTART_GAP_MS,
        });
        this.lastSavedMs = startupMs;
        this.startupMs = undefined;
      }
      if (atMs === this.lastSavedMs && gaps.length === 0) return;
      await this.storage.checkpointCoverage({ kind: "running", atMs, gaps });
      this.lastSavedMs = atMs;
      this.gaps.splice(0, gaps.length);
    } catch (cause) {
      this.logger.error("collector coverage checkpoint not saved", { cause });
    }
  }
}
