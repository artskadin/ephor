import { z } from "zod";
import { NODE_NAME_FRAGMENT_FORM } from "./incidents";
import { WholeNumber } from "./journal-list-query";

const UnixSeconds = WholeNumber.pipe(
  z.int().nonnegative().max(8_640_000_000_000),
);

export const TIMELINE_BUCKET_SECONDS = {
  "24h": 30 * 60,
  "7d": 3 * 3600,
  "30d": 12 * 3600,
} as const;

const BucketCounts = { "24h": 48, "7d": 56, "30d": 60 } as const;

export const JournalTimelineQuerySchema = z
  .object({
    from: UnixSeconds,
    to: UnixSeconds,
    period: z.enum(["24h", "7d", "30d"]),
    nodeContains: z.string().regex(NODE_NAME_FRAGMENT_FORM).optional(),
  })
  .strict()
  .refine(({ from, to, period }) => {
    const duration = TIMELINE_BUCKET_SECONDS[period] * BucketCounts[period];
    return from < to && from === Math.max(0, to - duration);
  }, "from and to must match the selected rolling period");

export type JournalTimelineQuery = z.infer<typeof JournalTimelineQuerySchema>;

export interface TimelineBucket {
  from: number;
  to: number;
  incident: "none" | "warn" | "critical";
  observations: "full" | "partial" | "gap" | "unknown" | "not_monitored";
  collectorGap: boolean;
  expectedSlots: number;
  measuredSlots: number;
  fullSlots: number;
}

export interface JournalTimeline {
  from: number;
  to: number;
  buckets: TimelineBucket[];
}
