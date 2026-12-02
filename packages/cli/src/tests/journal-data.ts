import {
  type CoverageGapListQuery,
  type CoverageGapListResponse,
  type IncidentDetailResponse,
  type IncidentEvent,
  type IncidentSummary,
  type JournalEntry,
  type JournalPage,
  type JournalTimeline,
  type JournalTimelineQuery,
  type RecordedCoverageGap,
  TIMELINE_BUCKET_SECONDS,
  type TimelineBucket,
} from "@ephorate/core";

export const JOURNAL_NOW = 1_800_000_000;

export function journalGap(
  id: number,
  toMs = JOURNAL_NOW * 1000,
  reason: RecordedCoverageGap["reason"] = "tick_gap",
): RecordedCoverageGap {
  return { id, fromMs: toMs - 15_125, toMs, reason };
}

export function journalGapPage(
  {
    from = JOURNAL_NOW + 1 - 86_400,
    to = JOURNAL_NOW + 1,
  }: CoverageGapListQuery = {},
  gaps: RecordedCoverageGap[] = [],
  nextBeforeId: number | null = null,
): CoverageGapListResponse {
  return { from, to, gaps, nextBeforeId };
}

export function journalEvent(id: number, value = 96): IncidentEvent {
  return {
    id,
    observedAt: JOURNAL_NOW,
    kind: "changed",
    assessment: {
      state: "breached",
      severity: "critical",
      evidence: { kind: "threshold", value },
    },
  };
}

export function journalCard(
  id: number,
  lastEvent = journalEvent(id),
  nodeName = "gateway",
): IncidentSummary {
  return {
    id,
    state: "open",
    subject: {
      kind: "system",
      nodeName,
      check: {
        kind: "threshold",
        metric: "system.disk_percent",
        threshold: { warn: 85, critical: 95, worseWhen: "above" },
      },
    },
    firstObservedAt: JOURNAL_NOW,
    lastEventId: lastEvent.id,
    lastEventAt: lastEvent.observedAt,
    endedAt: null,
    endReason: null,
    unread: true,
    readThroughEventId: null,
    lastEvent,
  };
}

export function journalDetail(
  id: number,
  events: IncidentEvent[],
): IncidentDetailResponse {
  const { lastEvent: _lastEvent, ...incident } = journalCard(id, events.at(-1));
  return { incident, events, nextAfterEventId: null };
}

export function incidentEntry(incident: IncidentSummary): JournalEntry {
  return {
    kind: "incident",
    updatedAtMs: incident.lastEventAt * 1000,
    incident,
  };
}

export function gapEntry(gap: RecordedCoverageGap): JournalEntry {
  return { kind: "gap", updatedAtMs: gap.toMs, gap };
}

export function journalPage(
  {
    from = JOURNAL_NOW + 1 - 86_400,
    to = JOURNAL_NOW + 1,
  }: Partial<Pick<JournalPage, "from" | "to">> = {},
  entries: JournalEntry[] = [],
  nextCursor: string | null = null,
): JournalPage {
  return { from, to, entries, nextCursor };
}

export function journalTimelineOf(
  { from, to, period }: JournalTimelineQuery,
  samples: readonly Partial<TimelineBucket>[] = [],
): JournalTimeline {
  const width = TIMELINE_BUCKET_SECONDS[period];
  return {
    from,
    to,
    buckets: Array.from(
      { length: Math.ceil((to - from) / width) },
      (_, index) => ({
        from: from + index * width,
        to: Math.min(to, from + (index + 1) * width),
        incident: "none",
        observations: "unknown",
        collectorGap: false,
        expectedSlots: 0,
        measuredSlots: 0,
        fullSlots: 0,
        ...samples[index],
      }),
    ),
  };
}
