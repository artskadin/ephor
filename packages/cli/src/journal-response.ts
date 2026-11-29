import { z } from "zod";

const Id = z.int().positive();
const Timestamp = z.int().nonnegative().max(8_640_000_000_000);
const Milliseconds = z.int().nonnegative().max(8_640_000_000_000_000);
const Count = z.int().nonnegative();
const Verdict = z.enum(["ok", "partial", "blocked", "down", "unknown"]);
const StopReason = z.enum(["not_monitored", "rule_changed"]);

export const CoverageGapPageSchema = z
  .object({
    from: Timestamp,
    to: Timestamp,
    gaps: z.array(
      z
        .object({
          id: Id,
          fromMs: Milliseconds,
          toMs: Milliseconds,
          reason: z.enum(["tick_gap", "restart"]),
        })
        .strict(),
    ),
    nextBeforeId: Id.nullable(),
  })
  .strict()
  .refine(
    ({ from, to, gaps, nextBeforeId }) =>
      from < to &&
      (nextBeforeId === null || nextBeforeId === gaps.at(-1)?.id) &&
      gaps.every(
        (gap, index) =>
          gap.fromMs < gap.toMs &&
          gap.fromMs < to * 1000 &&
          gap.toMs > from * 1000 &&
          (index === 0 || gap.id < (gaps[index - 1]?.id ?? 0)),
      ),
  );
const Endpoint = z
  .object({
    name: z.string(),
    transport: z.enum(["tcp", "https"]),
    destination: z.string(),
  })
  .strict();
const Machine = z.union([
  z.object({ kind: z.literal("local") }).strict(),
  z.object({ kind: z.literal("ssh_alias"), alias: z.string() }).strict(),
  z
    .object({
      kind: z.literal("ssh_host"),
      host: z.string(),
      port: Id.optional(),
    })
    .strict(),
]);
const Threshold = z
  .object({
    warn: z.number().optional(),
    critical: z.number().optional(),
    worseWhen: z.enum(["above", "below"]),
  })
  .strict();

const Subject = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("network"),
      nodeName: z.string(),
      endpoint: Endpoint,
      targets: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      kind: z.literal("system"),
      nodeName: z.string(),
      machine: Machine.optional(),
      check: z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("threshold"),
            metric: z.string(),
            threshold: Threshold,
            referenceMbps: z.number().optional(),
          })
          .strict(),
        z
          .object({ kind: z.literal("port_audit"), expected: z.array(Count) })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("measurement"),
      nodeName: z.string(),
      machine: Machine.optional(),
      check: z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("endpoint"),
            endpoint: Endpoint,
            targets: z.array(z.string()),
          })
          .strict(),
        z.object({ kind: z.literal("probe"), probe: z.string() }).strict(),
        z.object({ kind: z.literal("port_inventory") }).strict(),
      ]),
    })
    .strict(),
]);

const Countries = z.array(
  z
    .object({
      country: z.string(),
      role: z.enum(["target", "control"]),
      selected: Count,
      reported: Count,
      passed: Count,
      reportingPoints: z.array(z.string()).optional(),
    })
    .strict(),
);
const Evidence = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("network"),
      verdict: Verdict,
      countries: Countries,
    })
    .strict(),
  z.object({ kind: z.literal("threshold"), value: z.number() }).strict(),
  z
    .object({
      kind: z.literal("port_audit"),
      missing: z.array(Count),
      undeclared: z.array(Count),
    })
    .strict(),
  z
    .object({
      kind: z.literal("measurement"),
      reason: z.string(),
      detail: z.string().optional(),
      countries: Countries.optional(),
    })
    .strict(),
]);
const Assessment = z.discriminatedUnion("state", [
  z.object({ state: z.literal("healthy"), evidence: Evidence }).strict(),
  z.object({ state: z.literal("not_measured"), evidence: Evidence }).strict(),
  z
    .object({
      state: z.literal("breached"),
      severity: z.enum(["warn", "critical"]),
      evidence: Evidence,
    })
    .strict(),
]);
const Event = z.discriminatedUnion("kind", [
  z
    .object({
      id: Id,
      observedAt: Timestamp,
      kind: z.enum([
        "opened",
        "changed",
        "measurement_lost",
        "measurement_resumed",
        "recovered",
      ]),
      assessment: Assessment,
    })
    .strict(),
  z
    .object({
      id: Id,
      observedAt: Timestamp,
      kind: z.literal("observation_stopped"),
      reason: StopReason,
    })
    .strict(),
]);

export const JournalReadStateSchema = z
  .object({
    readThroughEventId: Id.nullable(),
    unread: z.boolean(),
  })
  .strict();
const Card = JournalReadStateSchema.extend({
  id: Id,
  subject: Subject,
  state: z.enum(["open", "recovered", "observation_stopped"]),
  firstObservedAt: Timestamp,
  lastEventAt: Timestamp,
  lastEventId: Id,
  endedAt: Timestamp.nullable(),
  endReason: z.union([z.literal("recovery_observed"), StopReason]).nullable(),
}).strict();

export const JournalListSchema = z
  .object({
    incidents: z.array(Card.extend({ lastEvent: Event }).strict()),
    from: Timestamp,
    to: Timestamp,
    nextBeforeId: Id.nullable(),
  })
  .strict();

export const JournalDetailSchema = z
  .object({
    incident: Card,
    events: z.array(Event),
    nextAfterEventId: Id.nullable(),
  })
  .strict();

export const JournalUnreadSchema = z
  .object({
    count: Count,
    ids: z.array(Id).optional(),
  })
  .strict()
  .refine(
    ({ count, ids }) =>
      ids === undefined ||
      (ids.length === count &&
        ids.every((id, index) => index === 0 || id < (ids[index - 1] ?? 0))),
  );
