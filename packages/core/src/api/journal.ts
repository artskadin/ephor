import { z } from "zod";
import type { RecordedCoverageGap } from "./coverage-gaps";
import { type IncidentSummary, NODE_NAME_FRAGMENT_FORM } from "./incidents";
import { PageSize, WholeNumber } from "./journal-list-query";

const UnixSeconds = z.int().nonnegative().max(8_640_000_000_000);
const RowKind = z.enum(["incident", "gap"]);
const NodeFragment = z.string().regex(NODE_NAME_FRAGMENT_FORM);

export const JournalQuerySchema = z.union([
  z
    .object({
      from: WholeNumber.pipe(UnixSeconds).optional(),
      to: WholeNumber.pipe(UnixSeconds).optional(),
      kind: RowKind.optional(),
      nodeContains: NodeFragment.optional(),
      limit: PageSize.optional(),
    })
    .strict(),
  z
    .object({
      cursor: z.string().regex(/^[A-Za-z0-9_-]+$/),
      limit: PageSize.optional(),
    })
    .strict(),
]);

export const JournalCursorSchema = z
  .object({
    from: UnixSeconds,
    to: UnixSeconds,
    kind: RowKind.optional(),
    nodeContains: NodeFragment.optional(),
    throughEventId: z.int().positive(),
    before: z
      .object({
        updatedAtMs: z.int().nonnegative(),
        eventId: z.int().positive(),
      })
      .strict(),
  })
  .strict()
  .refine(
    ({ from, to, throughEventId, before }) =>
      from < to &&
      before.eventId <= throughEventId &&
      before.updatedAtMs < to * 1000,
  );

export type JournalQuery = z.infer<typeof JournalQuerySchema>;

type JournalCursor = z.infer<typeof JournalCursorSchema>;

export interface JournalPageFilter {
  from: number;
  to: number;
  kind?: JournalCursor["kind"];
  nodeContains?: string | undefined;
  throughEventId?: number | undefined;
  before?: JournalCursor["before"] | undefined;
  limit: number;
}

export type JournalEntry =
  | { kind: "incident"; updatedAtMs: number; incident: IncidentSummary }
  | { kind: "gap"; updatedAtMs: number; gap: RecordedCoverageGap };

export interface JournalPage {
  from: number;
  to: number;
  entries: JournalEntry[];
  nextCursor: string | null;
}
