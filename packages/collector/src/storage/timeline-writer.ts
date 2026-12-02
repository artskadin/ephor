import type { DatabaseSync } from "node:sqlite";
import type { TimelineSample, TimelineSchedule } from "@ephorate/core";

export function startTimeline(
  database: DatabaseSync,
  atMs: number,
  schedules: readonly TimelineSchedule[],
): number {
  // An unclean shutdown leaves the last durable tick or completed run.
  database
    .prepare(`
    UPDATE timeline_epochs
    SET ended_at_ms = MAX(started_at_ms, MIN(?, COALESCE(
      ended_at_ms,
      MAX(started_at_ms,
        COALESCE((SELECT last_tick_ms FROM collector_coverage WHERE singleton = 1), started_at_ms),
        COALESCE(last_run_at_ms + 1, started_at_ms))
    )))
    WHERE ended_at_ms IS NULL OR ended_at_ms > ?
  `)
    .run(atMs, atMs);
  const { lastInsertRowid } = database
    .prepare("INSERT INTO timeline_epochs (started_at_ms) VALUES (?)")
    .run(atMs);
  const insert = database.prepare(`
    INSERT INTO timeline_schedules
      (epoch_id, node_name, probe_name, interval_ms, first_due_at_ms, scope_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const schedule of schedules) {
    insert.run(
      lastInsertRowid,
      schedule.nodeName,
      schedule.probeName,
      schedule.intervalMs,
      schedule.firstDueAtMs,
      JSON.stringify({
        checks: schedule.checks,
        controls: schedule.controls,
        reachabilityThresholds: schedule.reachabilityThresholds,
      }),
    );
  }
  return Number(lastInsertRowid);
}

export function stopTimeline(
  database: DatabaseSync,
  epochId: number,
  atMs: number,
): void {
  database
    .prepare(`
    UPDATE timeline_epochs SET ended_at_ms = MAX(started_at_ms, ?)
    WHERE id = ? AND ended_at_ms IS NULL
  `)
    .run(atMs, epochId);
}

const SEVERITY = { none: 0, warn: 1, critical: 2 } as const;

export function writeTimelineSample(
  database: DatabaseSync,
  sample: TimelineSample,
): void {
  database
    .prepare(`
    UPDATE timeline_epochs SET last_run_at_ms = ?
    WHERE id = ? AND ended_at_ms IS NULL
      AND (last_run_at_ms IS NULL OR last_run_at_ms < ?)
  `)
    .run(sample.completedAtMs, sample.epochId, sample.completedAtMs);
  if (
    sample.severity !== "none" ||
    (sample.dueAtMs === undefined && sample.coverage !== "none")
  ) {
    database
      .prepare(`
      INSERT INTO timeline_samples (observed_at_ms, node_name, severity)
      VALUES (?, ?, ?)
      ON CONFLICT (observed_at_ms, node_name) DO UPDATE SET
        severity = MAX(severity, excluded.severity)
    `)
      .run(sample.completedAtMs, sample.nodeName, SEVERITY[sample.severity]);
  }
  if (sample.dueAtMs === undefined || sample.coverage === "none") return;
  database
    .prepare(`
    INSERT INTO timeline_slots
      (due_at_ms, epoch_id, node_name, probe_name, measured_at_ms, full_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (due_at_ms, epoch_id, node_name, probe_name) DO UPDATE SET
      measured_at_ms = MIN(measured_at_ms, excluded.measured_at_ms),
      full_at_ms = CASE
        WHEN full_at_ms IS NULL THEN excluded.full_at_ms
        WHEN excluded.full_at_ms IS NULL THEN full_at_ms
        ELSE MIN(full_at_ms, excluded.full_at_ms)
      END
  `)
    .run(
      sample.dueAtMs,
      sample.epochId,
      sample.nodeName,
      sample.probeName,
      sample.completedAtMs,
      sample.coverage === "full" ? sample.completedAtMs : null,
    );
}

export function pruneTimeline(database: DatabaseSync, cutoffMs: number): void {
  database
    .prepare("DELETE FROM timeline_slots WHERE due_at_ms < ?")
    .run(cutoffMs);
  database
    .prepare(
      "DELETE FROM timeline_samples WHERE observed_at_ms < ? AND severity = 0",
    )
    .run(cutoffMs);
  database
    .prepare(`
    INSERT INTO timeline_retention (singleton, pruned_before_ms) VALUES (1, ?)
    ON CONFLICT (singleton) DO UPDATE SET
      pruned_before_ms = MAX(pruned_before_ms, excluded.pruned_before_ms)
  `)
    .run(cutoffMs);
}
