import type { DatabaseSync } from "node:sqlite";
import type {
  IncidentAssessment,
  IncidentDetailResponse,
  IncidentEvent,
  IncidentEventsFilter,
  IncidentListFilter,
  IncidentReadResult,
  IncidentSubject,
  IncidentSummary,
  IncidentUnreadResponse,
  ObservationStopReason,
} from "@ephorate/core";

interface ReadRow {
  last_event_id: number | null;
  read_through_event_id: number | null;
}

interface IncidentRow extends ReadRow {
  id: number;
  subject_json: string;
  state: IncidentSummary["state"];
  first_observed_at: number;
  last_event_at: number;
  ended_at: number | null;
  end_reason: IncidentSummary["endReason"];
}

interface EventRow {
  id: number;
  observed_at: number;
  event_kind: IncidentEvent["kind"];
  evidence_json: string;
}

interface SummaryRow extends IncidentRow {
  event_id: number | null;
  event_observed_at: number;
  event_kind: EventRow["event_kind"];
  event_evidence_json: string;
}

const CARD_COLUMNS = `
  i.id, i.subject_json, i.state, i.first_observed_at, i.last_event_at,
  i.last_event_id, i.read_through_event_id, i.ended_at, i.end_reason
`;
const UNREAD = "last_event_id > COALESCE(read_through_event_id, 0)";

export function unreadIncidents(
  database: DatabaseSync,
  withQueue: boolean,
): IncidentUnreadResponse {
  if (withQueue) {
    const rows = database
      .prepare(`SELECT id FROM incidents WHERE ${UNREAD} ORDER BY id DESC`)
      .all() as unknown as { id: number }[];
    const ids = rows.map(({ id }) => id);
    return { count: ids.length, ids };
  }

  const row = database
    .prepare(`SELECT COUNT(*) AS count FROM incidents WHERE ${UNREAD}`)
    .get() as { count: number };
  return { count: row.count };
}

export function listIncidents(
  database: DatabaseSync,
  filter: IncidentListFilter,
): IncidentSummary[] {
  const conditions = [
    "i.first_observed_at < ?",
    "(i.ended_at IS NULL OR i.ended_at >= ?)",
  ];
  const params: (string | number)[] = [filter.to, filter.from];
  if (filter.node !== undefined) {
    conditions.push("i.node_name = ?");
    params.push(filter.node);
  }
  if (filter.nodeContains !== undefined) {
    conditions.push("instr(lower(i.node_name), lower(?)) > 0");
    params.push(filter.nodeContains);
  }
  if (filter.beforeId !== undefined) {
    conditions.push("i.id < ?");
    params.push(filter.beforeId);
  }

  // One row per card; joining its whole timeline would page the events.
  const rows = database
    .prepare(`
    SELECT ${CARD_COLUMNS}, e.id AS event_id, e.observed_at AS event_observed_at,
           e.event_kind, e.evidence_json AS event_evidence_json
    FROM incidents AS i
    LEFT JOIN journal_events AS e ON e.id = i.last_event_id AND e.incident_id = i.id
    WHERE ${conditions.join(" AND ")}
    ORDER BY i.id DESC
    LIMIT ?
  `)
    .all(...params, filter.limit) as unknown as SummaryRow[];
  return rows.map((row) => {
    if (row.event_id === null)
      throw new Error(`incident ${row.id} has no matching last event`);
    return {
      ...cardOf(row),
      lastEvent: eventOf({
        id: row.event_id,
        observed_at: row.event_observed_at,
        event_kind: row.event_kind,
        evidence_json: row.event_evidence_json,
      }),
    };
  });
}

/** The caller keeps the card and event page in one read snapshot. */
export function getIncident(
  database: DatabaseSync,
  id: number,
  { afterEventId = 0, limit }: IncidentEventsFilter,
): IncidentDetailResponse | undefined {
  const row = database
    .prepare(`SELECT ${CARD_COLUMNS} FROM incidents AS i WHERE i.id = ?`)
    .get(id) as IncidentRow | undefined;
  if (row === undefined) return undefined;

  const fetched = database
    .prepare(`
    SELECT id, observed_at, event_kind, evidence_json FROM journal_events
    WHERE incident_id = ? AND id > ?
    ORDER BY id ASC
    LIMIT ?
  `)
    .all(id, afterEventId, limit + 1) as unknown as EventRow[];
  const events = fetched.slice(0, limit).map(eventOf);
  return {
    incident: cardOf(row),
    events,
    nextAfterEventId:
      fetched.length > limit ? (events.at(-1)?.id ?? null) : null,
  };
}

export function markIncidentRead(
  database: DatabaseSync,
  id: number,
  throughEventId: number,
): IncidentReadResult {
  const saved = database
    .prepare(`
    UPDATE incidents
    SET read_through_event_id = MAX(COALESCE(read_through_event_id, 0), ?)
    WHERE id = ? AND EXISTS (
      SELECT 1 FROM journal_events WHERE id = ? AND incident_id = incidents.id
    )
    RETURNING last_event_id, read_through_event_id
  `)
    .get(throughEventId, id, throughEventId) as ReadRow | undefined;

  if (saved !== undefined) return { kind: "saved", state: readStateOf(saved) };
  return database.prepare("SELECT id FROM incidents WHERE id = ?").get(id)
    ? { kind: "wrong_event" }
    : { kind: "unknown_incident" };
}

function readStateOf(row: ReadRow) {
  if (row.last_event_id === null)
    throw new Error("incident has no committed event");
  return {
    readThroughEventId: row.read_through_event_id,
    unread: row.last_event_id > (row.read_through_event_id ?? 0),
  };
}

function cardOf(row: IncidentRow): IncidentDetailResponse["incident"] {
  if (row.last_event_id === null)
    throw new Error(`incident ${row.id} has no committed event`);
  return {
    id: row.id,
    subject: JSON.parse(row.subject_json) as IncidentSubject,
    state: row.state,
    firstObservedAt: row.first_observed_at,
    lastEventAt: row.last_event_at,
    lastEventId: row.last_event_id,
    endedAt: row.ended_at,
    endReason: row.end_reason,
    ...readStateOf(row),
  };
}

function eventOf(row: EventRow): IncidentEvent {
  const { id, observed_at: observedAt, event_kind: kind } = row;
  const evidence = JSON.parse(row.evidence_json);
  if (kind === "observation_stopped") {
    return {
      id,
      observedAt,
      kind,
      reason: (evidence as { reason: ObservationStopReason }).reason,
    };
  }
  return { id, observedAt, kind, assessment: evidence as IncidentAssessment };
}
