import type { CoverageGap, RecordedCoverageGap } from "../api/coverage-gaps";
import type {
  IncidentDetailResponse,
  IncidentReadResult,
  IncidentSummary,
  IncidentUnreadResponse,
} from "../api/incidents";
import type { JournalEntry, JournalPageFilter } from "../api/journal";
import type {
  JournalTimeline,
  JournalTimelineQuery,
} from "../api/journal-timeline";
import type { IncidentMonitor, JournalBatch } from "../journal/incidents";
import type { TimelineSchedule } from "../journal/timeline";
import type { MetricStatus } from "../state/node-state";
import type { MetricPoint } from "../types/metrics";

export interface QueryFilter {
  node?: string | undefined;
  metric?: string | undefined;
  from?: number | undefined;
  to?: number | undefined;
  limit?: number | undefined;
}

export interface IncidentListFilter {
  node?: string | undefined;
  nodeContains?: string | undefined;
  from: number;
  to: number;
  beforeId?: number | undefined;
  limit: number;
}

export interface IncidentEventsFilter {
  afterEventId?: number | undefined;
  limit: number;
}

export interface CoverageGapListFilter extends CoverageGap {
  beforeId?: number | undefined;
  limit: number;
}

export type CoverageCheckpoint =
  | { kind: "startup"; atMs: number; gapAfterMs: number }
  | { kind: "running"; atMs: number; gaps: readonly CoverageGap[] };

/** A node's problem, known and owned: notifications keep quiet about it. */
export interface Acknowledgement {
  node: string;
  note?: string | undefined;
  /** Unix seconds. */
  since: number;
  /** Unix seconds: gone at this moment, whatever the node does. */
  until?: number | undefined;
  /** What was acknowledged: the node's status at `since`. */
  status: MetricStatus;
  /**
   * Nagios's two kinds: `false` lasts while the node keeps `status`, any
   * change is news again; `true` ("sticky") lasts until the node is ok.
   */
  untilOk: boolean;
}

export interface Storage {
  migrate(): Promise<void>;
  write(points: readonly MetricPoint[], journal?: JournalBatch): Promise<void>;
  checkpointCoverage(checkpoint: CoverageCheckpoint): Promise<void>;
  startTimeline(
    atMs: number,
    schedules: readonly TimelineSchedule[],
  ): Promise<number>;
  stopTimeline(epochId: number, atMs: number): Promise<void>;
  journalTimeline(
    query: JournalTimelineQuery,
    observedBeforeMs: number,
  ): Promise<JournalTimeline>;
  /** Ordered by journal event id descending. `limit` is the fetch limit. */
  listCoverageGaps(
    filter: CoverageGapListFilter,
  ): Promise<RecordedCoverageGap[]>;
  reconcileIncidents(
    monitors: readonly IncidentMonitor[],
    observedAt: number,
  ): Promise<void>;
  /** Ordered by opening id, newest first. `limit` is the fetch limit. */
  listIncidents(filter: IncidentListFilter): Promise<IncidentSummary[]>;
  listJournal(
    filter: JournalPageFilter,
  ): Promise<{ entries: JournalEntry[]; throughEventId: number }>;
  unreadIncidents(withQueue: boolean): Promise<IncidentUnreadResponse>;
  getIncident(
    id: number,
    filter: IncidentEventsFilter,
  ): Promise<IncidentDetailResponse | undefined>;
  markIncidentRead(
    id: number,
    throughEventId: number,
  ): Promise<IncidentReadResult>;
  query(filter: QueryFilter): Promise<MetricPoint[]>;
  latest(node?: string): Promise<MetricPoint[]>;
  prune(olderThanTs: number): Promise<number>;
  /** One per node: a second replaces the first. */
  acknowledge(acknowledgement: Acknowledgement): Promise<void>;
  /** Whether there was one to remove. */
  unacknowledge(node: string): Promise<boolean>;
  /** In force at `now`, unix seconds: no `until`, or a later one. By node. */
  acknowledgements(now: number): Promise<Acknowledgement[]>;
  /** Removes those whose `until` has passed at `now`; how many. */
  expireAcknowledgements(now: number): Promise<number>;
  close(): Promise<void>;
}
