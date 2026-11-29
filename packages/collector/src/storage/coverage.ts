import type { DatabaseSync } from "node:sqlite";
import type { CoverageCheckpoint } from "@ephorate/core";

/** The caller commits the gaps and the new checkpoint in one transaction. */
export function writeCoverage(
  database: DatabaseSync,
  checkpoint: CoverageCheckpoint,
): void {
  const { atMs } = checkpoint;
  const insertGap = (
    fromMs: number,
    toMs: number,
    reason: "restart" | "tick_gap",
  ) => {
    database
      .prepare(`
        INSERT INTO journal_events (incident_id, observed_at, event_kind, evidence_json)
        VALUES (NULL, ?, 'coverage_gap', ?)
      `)
      .run(Math.floor(toMs / 1000), JSON.stringify({ fromMs, toMs, reason }));
  };

  if (checkpoint.kind === "startup") {
    const previous = database
      .prepare(
        "SELECT last_tick_ms FROM collector_coverage WHERE singleton = 1",
      )
      .get() as { last_tick_ms: number } | undefined;
    if (previous && atMs - previous.last_tick_ms > checkpoint.gapAfterMs)
      insertGap(previous.last_tick_ms, atMs, "restart");
  } else {
    for (const { fromMs, toMs } of checkpoint.gaps)
      insertGap(fromMs, toMs, "tick_gap");
  }

  database
    .prepare(`
      INSERT INTO collector_coverage (singleton, last_tick_ms) VALUES (1, ?)
      ON CONFLICT (singleton) DO UPDATE SET last_tick_ms = excluded.last_tick_ms
    `)
    .run(atMs);
}
