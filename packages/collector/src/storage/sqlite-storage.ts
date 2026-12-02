import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import {
  type Acknowledgement,
  type CoverageCheckpoint,
  type CoverageGapListFilter,
  type IncidentDetailResponse,
  type IncidentEventsFilter,
  type IncidentListFilter,
  type IncidentMonitor,
  type IncidentReadResult,
  type IncidentSummary,
  type IncidentUnreadResponse,
  isMetricStatus,
  type JournalBatch,
  type JournalPageFilter,
  type JournalTimeline,
  type JournalTimelineQuery,
  type Logger,
  type MetricPoint,
  type QueryFilter,
  type RecordedCoverageGap,
  type Storage,
  type TimelineSchedule,
} from "@ephorate/core";
import { listCoverageGaps, writeCoverage } from "./coverage";
import { stopUnmonitoredIncidents, writeJournal } from "./journal";
import {
  getIncident,
  listIncidents,
  listJournal,
  markIncidentRead,
  unreadIncidents,
} from "./journal-reader";
import { applyMigrations, MIGRATIONS, SILENT_LOGGER } from "./migrations";
import { timelineBuckets } from "./timeline-reader";
import {
  pruneTimeline,
  startTimeline,
  stopTimeline,
  writeTimelineSample,
} from "./timeline-writer";

interface AcknowledgementRow {
  node: string;
  note: string | null;
  since: number;
  until: number | null;
  status: string;
  until_ok: number;
}

interface MetricRow {
  ts: number;
  node: string;
  metric: string;
  value: number | null;
  ok: number | null;
  meta: string | null;
}

export class SqliteStorage implements Storage {
  private readonly database: DatabaseSync;
  private readonly logger: Logger;

  constructor(
    private readonly path: string,
    logger: Logger = SILENT_LOGGER,
  ) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.database = new DatabaseSync(path);
    this.logger = logger;

    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = NORMAL");
  }

  async migrate(): Promise<void> {
    applyMigrations(this.database, MIGRATIONS, this.logger);
  }

  async write(
    points: readonly MetricPoint[],
    journal?: JournalBatch,
  ): Promise<void> {
    if (
      points.length === 0 &&
      !journal?.observations.length &&
      !journal?.timeline
    )
      return;

    // A repeat replaces: a forced run can land in the same second as a
    // scheduled one.
    const insert = this.database.prepare(`
      INSERT INTO metrics (ts, node, metric, value, ok, meta)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (node, metric, ts) DO UPDATE SET
        value = excluded.value,
        ok    = excluded.ok,
        meta  = excluded.meta
    `);

    // The `ts` guard keeps a late retry from dragging the state backwards.
    const upsertLatest = this.database.prepare(`
      INSERT INTO metrics_latest (node, metric, ts, value, ok, meta)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (node, metric) DO UPDATE SET
        ts    = excluded.ts,
        value = excluded.value,
        ok    = excluded.ok,
        meta  = excluded.meta
      WHERE excluded.ts >= metrics_latest.ts
    `);

    this.transaction("BEGIN IMMEDIATE", () => {
      for (const point of points) {
        const value = point.value ?? null;
        const ok = point.ok === undefined ? null : point.ok ? 1 : 0;
        const meta = point.meta ? JSON.stringify(point.meta) : null;

        insert.run(point.ts, point.node, point.metric, value, ok, meta);
        upsertLatest.run(point.node, point.metric, point.ts, value, ok, meta);
      }
      if (journal !== undefined) writeJournal(this.database, journal);
      if (journal?.timeline !== undefined)
        writeTimelineSample(this.database, journal.timeline);
    });
  }

  async checkpointCoverage(checkpoint: CoverageCheckpoint): Promise<void> {
    this.transaction("BEGIN IMMEDIATE", () =>
      writeCoverage(this.database, checkpoint),
    );
  }

  async startTimeline(
    atMs: number,
    schedules: readonly TimelineSchedule[],
  ): Promise<number> {
    return this.transaction("BEGIN IMMEDIATE", () =>
      startTimeline(this.database, atMs, schedules),
    );
  }

  async stopTimeline(epochId: number, atMs: number): Promise<void> {
    stopTimeline(this.database, epochId, atMs);
  }

  async journalTimeline(
    query: JournalTimelineQuery,
    observedBeforeMs: number,
  ): Promise<JournalTimeline> {
    const { from, to } = query;
    if (this.path === ":memory:") {
      return this.transaction("BEGIN", () => ({
        from,
        to,
        buckets: Array.from(
          timelineBuckets(this.database, query, observedBeforeMs),
        ).filter((bucket) => bucket !== null),
      }));
    }

    // Keep a consistent WAL snapshot without holding the writer connection
    // while yielding between slices of a long history read.
    const reader = new DatabaseSync(this.path, { readOnly: true });
    const buckets: JournalTimeline["buckets"] = [];
    try {
      reader.exec("BEGIN");
      for (const bucket of timelineBuckets(reader, query, observedBeforeMs)) {
        if (bucket === null) await setImmediate();
        else buckets.push(bucket);
      }
      return { from, to, buckets };
    } finally {
      reader.close();
    }
  }

  async listCoverageGaps(
    filter: CoverageGapListFilter,
  ): Promise<RecordedCoverageGap[]> {
    return listCoverageGaps(this.database, filter);
  }

  async reconcileIncidents(
    monitors: readonly IncidentMonitor[],
    observedAt: number,
  ): Promise<void> {
    this.transaction("BEGIN IMMEDIATE", () =>
      stopUnmonitoredIncidents(this.database, monitors, observedAt),
    );
  }

  async listIncidents(filter: IncidentListFilter): Promise<IncidentSummary[]> {
    return listIncidents(this.database, filter);
  }

  async listJournal(filter: JournalPageFilter) {
    return this.transaction("BEGIN", () => listJournal(this.database, filter));
  }

  async unreadIncidents(withQueue: boolean): Promise<IncidentUnreadResponse> {
    return unreadIncidents(this.database, withQueue);
  }

  async getIncident(
    id: number,
    filter: IncidentEventsFilter,
  ): Promise<IncidentDetailResponse | undefined> {
    return this.transaction("BEGIN", () =>
      getIncident(this.database, id, filter),
    );
  }

  async markIncidentRead(
    id: number,
    throughEventId: number,
  ): Promise<IncidentReadResult> {
    return this.transaction("BEGIN IMMEDIATE", () =>
      markIncidentRead(this.database, id, throughEventId),
    );
  }

  async query(filter: QueryFilter): Promise<MetricPoint[]> {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (filter.node !== undefined) {
      conditions.push("node = ?");
      params.push(filter.node);
    }

    if (filter.metric !== undefined) {
      conditions.push("metric = ?");
      params.push(filter.metric);
    }

    if (filter.from !== undefined) {
      conditions.push("ts >= ?");
      params.push(filter.from);
    }

    if (filter.to !== undefined) {
      conditions.push("ts <= ?");
      params.push(filter.to);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = filter.limit !== undefined ? "LIMIT ?" : "";
    if (filter.limit !== undefined) params.push(filter.limit);

    // The tiebreaker is part of the contract: one run writes every metric
    // with the same ts, and a client pages by time window.
    const rows = this.database
      .prepare(
        `SELECT * FROM metrics ${where}
         ORDER BY ts DESC, node ASC, metric ASC ${limit}`,
      )
      .all(...params) as unknown as MetricRow[];

    return rows.map(rowToPoint);
  }

  async latest(node?: string): Promise<MetricPoint[]> {
    const params: string[] = [];
    const where = node !== undefined ? "WHERE node = ?" : "";
    if (node !== undefined) params.push(node);

    const rows = this.database
      .prepare(
        `SELECT ts, node, metric, value, ok, meta FROM metrics_latest ${where}`,
      )
      .all(...params) as unknown as MetricRow[];

    return rows.map(rowToPoint);
  }

  /** History only: `metrics_latest` keeps a silent node's last value, aged. */
  async prune(olderThanTs: number): Promise<number> {
    return this.transaction("BEGIN IMMEDIATE", () => {
      const result = this.database
        .prepare("DELETE FROM metrics WHERE ts < ?")
        .run(olderThanTs);
      pruneTimeline(this.database, olderThanTs * 1000);
      return Number(result.changes);
    });
  }

  async acknowledge(acknowledgement: Acknowledgement): Promise<void> {
    this.database
      .prepare(
        `INSERT INTO acknowledgements
           (node, note, since, until, status, until_ok)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (node) DO UPDATE SET
           note     = excluded.note,
           since    = excluded.since,
           until    = excluded.until,
           status   = excluded.status,
           until_ok = excluded.until_ok`,
      )
      .run(
        acknowledgement.node,
        acknowledgement.note ?? null,
        acknowledgement.since,
        acknowledgement.until ?? null,
        acknowledgement.status,
        acknowledgement.untilOk ? 1 : 0,
      );
  }

  async unacknowledge(node: string): Promise<boolean> {
    const result = this.database
      .prepare("DELETE FROM acknowledgements WHERE node = ?")
      .run(node);

    return Number(result.changes) > 0;
  }

  async acknowledgements(now: number): Promise<Acknowledgement[]> {
    const rows = this.database
      .prepare(
        `SELECT node, note, since, until, status, until_ok
         FROM acknowledgements
         WHERE until IS NULL OR until > ?
         ORDER BY node`,
      )
      .all(now) as unknown as AcknowledgementRow[];

    return rows.map(rowToAcknowledgement);
  }

  async expireAcknowledgements(now: number): Promise<number> {
    const result = this.database
      .prepare("DELETE FROM acknowledgements WHERE until <= ?")
      .run(now);

    return Number(result.changes);
  }

  async close(): Promise<void> {
    this.database.close();
  }

  private transaction<T>(
    begin: "BEGIN" | "BEGIN IMMEDIATE",
    operation: () => T,
  ): T {
    this.database.exec(begin);
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function rowToAcknowledgement(row: AcknowledgementRow): Acknowledgement {
  const acknowledgement: Acknowledgement = {
    node: row.node,
    since: row.since,
    status: isMetricStatus(row.status) ? row.status : "unknown",
    untilOk: row.until_ok === 1,
  };

  if (row.note !== null) acknowledgement.note = row.note;
  if (row.until !== null) acknowledgement.until = row.until;

  return acknowledgement;
}

function rowToPoint(row: MetricRow): MetricPoint {
  const point: MetricPoint = {
    ts: row.ts,
    node: row.node,
    metric: row.metric,
  };

  if (row.value !== null) point.value = row.value;
  if (row.ok !== null) point.ok = row.ok === 1;
  if (row.meta !== null) {
    point.meta = JSON.parse(row.meta) as Record<string, unknown>;
  }

  return point;
}
