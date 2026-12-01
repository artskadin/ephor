import { z } from "zod";
import { NODE_NAME_FORM } from "../config/schema";
import type {
  IncidentAssessment,
  IncidentSubject,
  ObservationStopReason,
} from "../journal/incidents";
import {
  JournalListQuerySchema,
  PageSize,
  PositiveId,
} from "./journal-list-query";

export const INCIDENT_EVENTS_DEFAULT_LIMIT = 100;
export const NODE_NAME_FRAGMENT_FORM = /^[a-z0-9_-]+$/i;

export const IncidentListQuerySchema = JournalListQuerySchema.safeExtend({
  node: z.string().regex(NODE_NAME_FORM, "letters, digits, - and _").optional(),
  nodeContains: z
    .string()
    .regex(NODE_NAME_FRAGMENT_FORM, "letters, digits, - and _")
    .optional(),
}).refine(
  ({ node, nodeContains }) => node === undefined || nodeContains === undefined,
  "Use either node or nodeContains",
);

export const IncidentParamsSchema = z.object({ id: PositiveId }).strict();

export const IncidentEventsQuerySchema = z
  .object({
    afterEventId: PositiveId.optional(),
    limit: PageSize.optional(),
  })
  .strict();

export const IncidentReadSchema = z
  .object({
    throughEventId: z.int().positive(),
  })
  .strict();

export const IncidentUnreadQuerySchema = z
  .object({ queue: z.literal("1").optional() })
  .strict();

export type IncidentListQuery = z.infer<typeof IncidentListQuerySchema>;
export type IncidentEventsQuery = z.infer<typeof IncidentEventsQuerySchema>;

export interface IncidentReadState {
  readThroughEventId: number | null;
  unread: boolean;
}

export interface IncidentUnreadResponse {
  count: number;
  /** Present only for a queue request. Ordered by opening id, newest first. */
  ids?: number[] | undefined;
}

interface IncidentCard extends IncidentReadState {
  id: number;
  subject: IncidentSubject;
  state: "open" | "recovered" | "observation_stopped";
  firstObservedAt: number;
  lastEventAt: number;
  lastEventId: number;
  endedAt: number | null;
  endReason: "recovery_observed" | ObservationStopReason | null;
}

export type IncidentEvent = {
  id: number;
  observedAt: number;
} & (
  | {
      kind:
        | "opened"
        | "changed"
        | "measurement_lost"
        | "measurement_resumed"
        | "recovered";
      assessment: IncidentAssessment;
    }
  | { kind: "observation_stopped"; reason: ObservationStopReason }
);

export interface IncidentSummary extends IncidentCard {
  lastEvent: IncidentEvent;
}

export interface IncidentListResponse {
  incidents: IncidentSummary[];
  from: number;
  to: number;
  nextBeforeId: number | null;
}

export interface IncidentDetailResponse {
  incident: IncidentCard;
  events: IncidentEvent[];
  nextAfterEventId: number | null;
}

export type IncidentReadResult =
  | { kind: "saved"; state: IncidentReadState }
  | { kind: "unknown_incident" }
  | { kind: "wrong_event" };
