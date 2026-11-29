import type { DatabaseSync } from "node:sqlite";
import type {
  CoverageCheckpoint,
  CoverageGapListFilter,
  RecordedCoverageGap,
} from "@ephorate/core";

/** The caller commits the gaps and the new checkpoint in one transaction. */
export function writeCoverage(
  database: DatabaseSync,
  checkpoint: CoverageCheckpoint,
): void {
  const { atMs } = checkpoint;
  const insertGap = (
    fromMs: number,
    toMs: number,
    reason: RecordedCoverageGap["reason"],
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

export function listCoverageGaps(
  database: DatabaseSync,
  { fromMs, toMs, beforeId, limit }: CoverageGapListFilter,
): RecordedCoverageGap[] {
  // The NULL incident id uses journal_events_by_incident without scanning
  // the node event timelines. Compare milliseconds, not observed_at.
  return database
    .prepare(`
      SELECT id,
             json_extract(evidence_json, '$.fromMs') AS fromMs,
             json_extract(evidence_json, '$.toMs') AS toMs,
             json_extract(evidence_json, '$.reason') AS reason
      FROM journal_events
      WHERE incident_id IS NULL AND event_kind = 'coverage_gap'
        AND json_extract(evidence_json, '$.fromMs') < ?
        AND json_extract(evidence_json, '$.toMs') > ?
        ${beforeId === undefined ? "" : "AND id < ?"}
      ORDER BY id DESC
      LIMIT ?
    `)
    .all(
      toMs,
      fromMs,
      ...(beforeId === undefined ? [] : [beforeId]),
      limit,
    ) as unknown as RecordedCoverageGap[];
}
