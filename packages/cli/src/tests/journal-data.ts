import type {
  IncidentDetailResponse,
  IncidentEvent,
  IncidentSummary,
} from "@ephorate/core";

export const JOURNAL_NOW = 1_800_000_000;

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
