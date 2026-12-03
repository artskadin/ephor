import type { JournalEntry } from "@ephorate/core";
import { z } from "zod";
import { journalEntryKey, journalPrecedes } from "./render/journal-text";

const Id = z.int().positive();
const Timestamp = z.int().nonnegative().max(8_640_000_000_000);
const Milliseconds = z.int().nonnegative().max(8_640_000_000_000_000);
const Count = z.int().nonnegative();
const Verdict = z.enum(["ok", "partial", "blocked", "down", "unknown"]);
const StopReason = z.enum(["not_monitored", "rule_changed"]);
const Gap = z
  .object({
    id: Id,
    fromMs: Milliseconds,
    toMs: Milliseconds,
    reason: z.enum(["tick_gap", "restart"]),
  })
  .strict();

export const CoverageGapPageSchema = z
  .object({
    from: Timestamp,
    to: Timestamp,
    gaps: z.array(Gap),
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
      invalid: Count.optional(),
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

const Summary = Card.extend({ lastEvent: Event }).strict();
export const JournalListSchema = z
  .object({
    incidents: z.array(Summary),
    from: Timestamp,
    to: Timestamp,
    nextBeforeId: Id.nullable(),
  })
  .strict();

export const JournalPageSchema = z
  .object({
    from: Timestamp,
    to: Timestamp,
    entries: z.array(
      z.discriminatedUnion("kind", [
        z
          .object({
            kind: z.literal("incident"),
            updatedAtMs: Milliseconds,
            incident: Summary,
          })
          .strict(),
        z
          .object({
            kind: z.literal("gap"),
            updatedAtMs: Milliseconds,
            gap: Gap,
          })
          .strict(),
      ]),
    ),
    nextCursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .nullable(),
  })
  .strict()
  .refine(({ from, to, entries, nextCursor }) => {
    if (from >= to || (nextCursor !== null && entries.length === 0))
      return false;
    const keys = new Set<string>();
    let previous: JournalEntry | undefined;
    for (const entry of entries as JournalEntry[]) {
      const key = journalEntryKey(entry);
      if (keys.has(key) || (previous && !journalPrecedes(previous, entry)))
        return false;
      if (entry.updatedAtMs >= to * 1000) return false;
      if (entry.kind === "gap") {
        const { fromMs, toMs } = entry.gap;
        if (fromMs >= toMs || toMs !== entry.updatedAtMs || toMs < from * 1000)
          return false;
      } else {
        const { firstObservedAt, lastEvent, lastEventAt, lastEventId } =
          entry.incident;
        if (
          lastEvent.id !== lastEventId ||
          firstObservedAt > lastEventAt ||
          lastEvent.observedAt !== lastEventAt ||
          lastEventAt * 1000 !== entry.updatedAtMs
        )
          return false;
      }
      keys.add(key);
      previous = entry;
    }
    return true;
  });

export const JournalDetailSchema = z
  .object({
    incident: Card,
    events: z.array(Event),
    nextAfterEventId: Id.nullable(),
  })
  .strict();

export const JournalTimelineSchema = z
  .object({
    from: Timestamp,
    to: Timestamp,
    buckets: z
      .array(
        z
          .object({
            from: Timestamp,
            to: Timestamp,
            incident: z.enum(["none", "warn", "critical"]),
            observations: z.enum([
              "full",
              "partial",
              "gap",
              "unknown",
              "not_monitored",
            ]),
            collectorGap: z.boolean(),
            expectedSlots: Count,
            measuredSlots: Count,
            fullSlots: Count,
          })
          .strict(),
      )
      .min(1)
      .max(60),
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
