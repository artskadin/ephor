import type { DatabaseSync } from "node:sqlite";
import {
  type JournalTimelineQuery,
  TIMELINE_BUCKET_SECONDS,
  type TimelineBucket,
} from "@ephorate/core";

interface EpochRow {
  id: number;
  startMs: number;
  endMs: number | null;
}

interface ScheduleRow {
  epochId: number;
  intervalMs: number | null;
  firstDueAtMs: number | null;
}

interface GapRow {
  fromMs: number;
  toMs: number;
}

const READ_SLICE_MS = 30 * 60 * 1000;

/** A null result is a yield point between bounded reads on the same snapshot. */
export function* timelineBuckets(
  database: DatabaseSync,
  query: JournalTimelineQuery,
  observedBeforeMs: number,
): Generator<TimelineBucket | null> {
  const { from, to, nodeContains, period } = query;
  const limitMs = Math.min(to * 1000, observedBeforeMs);
  const fragment = nodeContains?.toLowerCase() ?? null;
  const pruned = database
    .prepare(
      "SELECT pruned_before_ms AS cutoff FROM timeline_retention WHERE singleton = 1",
    )
    .get() as { cutoff: number } | undefined;
  const retainedFromMs = pruned?.cutoff ?? 0;
  const epochs = database
    .prepare(`
    SELECT id, started_at_ms AS startMs, ended_at_ms AS endMs
    FROM timeline_epochs
    WHERE started_at_ms < ? AND (ended_at_ms IS NULL OR ended_at_ms > ?)
  `)
    .all(limitMs, from * 1000) as unknown as EpochRow[];
  const schedules = database
    .prepare(`
    SELECT s.epoch_id AS epochId, s.interval_ms AS intervalMs, s.first_due_at_ms AS firstDueAtMs
    FROM timeline_schedules AS s
    JOIN timeline_epochs AS e ON e.id = s.epoch_id
    WHERE e.started_at_ms < :end AND (e.ended_at_ms IS NULL OR e.ended_at_ms > :start)
      AND (:fragment IS NULL OR instr(lower(s.node_name), :fragment) > 0)
  `)
    .all({
      start: from * 1000,
      end: limitMs,
      fragment,
    }) as unknown as ScheduleRow[];
  const schedulesByEpoch = new Map<number, ScheduleRow[]>();
  for (const schedule of schedules) {
    const sameEpoch = schedulesByEpoch.get(schedule.epochId);
    if (sameEpoch) sameEpoch.push(schedule);
    else schedulesByEpoch.set(schedule.epochId, [schedule]);
  }
  const gaps = database
    .prepare(`
    SELECT json_extract(evidence_json, '$.fromMs') AS fromMs,
           json_extract(evidence_json, '$.toMs') AS toMs
    FROM journal_events
    WHERE incident_id IS NULL AND event_kind = 'coverage_gap'
      AND json_extract(evidence_json, '$.toMs') > ?
      AND json_extract(evidence_json, '$.fromMs') < ?
      AND json_extract(evidence_json, '$.toMs') < ?
  `)
    .all(from * 1000, limitMs, observedBeforeMs) as unknown as GapRow[];
  const slots = database.prepare(`
    SELECT COUNT(*) AS measured,
           COUNT(CASE WHEN full_at_ms < :cutoff THEN 1 END) AS full
    FROM timeline_slots AS s
    JOIN timeline_epochs AS e ON e.id = s.epoch_id
    WHERE s.due_at_ms >= :start AND s.due_at_ms < :end
      AND s.measured_at_ms < :cutoff
      AND (e.ended_at_ms IS NULL OR s.due_at_ms < e.ended_at_ms)
      AND (:fragment IS NULL OR instr(lower(s.node_name), :fragment) > 0)
  `);
  const samples = database.prepare(`
    SELECT MAX(severity) AS severity FROM timeline_samples
    WHERE observed_at_ms >= :start AND observed_at_ms < :end
      AND (:fragment IS NULL OR instr(lower(node_name), :fragment) > 0)
  `);
  const events = database.prepare(`
    SELECT MAX(CASE WHEN json_extract(j.evidence_json, '$.state') = 'breached'
      THEN CASE json_extract(j.evidence_json, '$.severity')
        WHEN 'critical' THEN 2 WHEN 'warn' THEN 1 ELSE 0 END
      ELSE 0 END) AS severity
    FROM journal_events AS j JOIN incidents AS i ON i.id = j.incident_id
    WHERE j.observed_at >= :start AND j.observed_at < :end
      AND i.kind <> 'measurement'
      AND j.event_kind IN ('opened', 'changed', 'measurement_resumed', 'recovered')
      AND json_extract(j.evidence_json, '$.state') IN ('breached', 'healthy')
      AND json_extract(j.evidence_json, '$.evidence.kind') IN ('network', 'threshold', 'port_audit')
      AND (:fragment IS NULL OR instr(lower(i.node_name), :fragment) > 0)
  `);

  const width = TIMELINE_BUCKET_SECONDS[period];
  for (let cursor = from; cursor < to; cursor += width) {
    const end = Math.min(cursor + width, to);
    const startMs = cursor * 1000;
    const endMs = end * 1000;
    const knownEnd = Math.min(endMs, limitMs);
    let knownMs = 0;
    let monitoredMs = 0;
    let prunedCoverage = false;
    let expectedSlots = 0;
    for (const epoch of epochs) {
      const start = Math.max(startMs, epoch.startMs);
      const finish = Math.min(knownEnd, epoch.endMs ?? knownEnd);
      if (start >= finish) continue;
      knownMs += finish - start;
      const matched = schedulesByEpoch.get(epoch.id);
      if (matched === undefined) continue;
      monitoredMs += finish - start;
      if (start < retainedFromMs) prunedCoverage = true;
      for (const schedule of matched) {
        expectedSlots += expectedBetween(schedule, start, finish);
      }
    }

    let measuredSlots = 0;
    let fullSlots = 0;
    let measured = false;
    let severity = 0;
    for (let start = startMs; start < knownEnd; start += READ_SLICE_MS) {
      const finish = Math.min(knownEnd, start + READ_SLICE_MS);
      if (expectedSlots > 0 && finish > retainedFromMs) {
        const counts = slots.get({
          start: Math.max(start, retainedFromMs),
          end: finish,
          cutoff: limitMs,
          fragment,
        }) as { measured: number; full: number };
        measuredSlots += counts.measured;
        fullSlots += counts.full;
      }
      const actual = samples.get({ start, end: finish, fragment }) as {
        severity: number | null;
      };
      measured ||= actual.severity !== null;
      const saved = events.get({
        start: Math.ceil(start / 1000),
        end: Math.ceil(finish / 1000),
        fragment,
      }) as { severity: number | null };
      measured ||= saved.severity !== null;
      severity = Math.max(severity, actual.severity ?? 0, saved.severity ?? 0);
      yield null;
    }
    const collectorGap = gaps.some(
      (gap) => gap.fromMs < endMs && gap.toMs > startMs,
    );
    measured ||= measuredSlots > 0;
    const uncertain = knownMs < endMs - startMs || prunedCoverage;
    const observations: TimelineBucket["observations"] = collectorGap
      ? measured
        ? "partial"
        : "gap"
      : monitoredMs === 0 && !uncertain && !measured
        ? "not_monitored"
        : uncertain || expectedSlots === 0
          ? measured
            ? "partial"
            : "unknown"
          : fullSlots === expectedSlots && monitoredMs === knownMs
            ? "full"
            : measured
              ? "partial"
              : "gap";
    yield {
      from: cursor,
      to: end,
      incident: severity === 2 ? "critical" : severity === 1 ? "warn" : "none",
      observations,
      collectorGap,
      expectedSlots,
      measuredSlots,
      fullSlots,
    };
  }
}

function expectedBetween(
  schedule: ScheduleRow,
  startMs: number,
  endMs: number,
): number {
  const { firstDueAtMs, intervalMs } = schedule;
  if (firstDueAtMs === null || intervalMs === null || firstDueAtMs >= endMs)
    return 0;
  const first = Math.max(startMs, firstDueAtMs);
  return (
    Math.ceil((endMs - firstDueAtMs) / intervalMs) -
    Math.ceil((first - firstDueAtMs) / intervalMs)
  );
}
