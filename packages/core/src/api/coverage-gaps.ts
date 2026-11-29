import { z } from "zod";
import { JournalListQuerySchema, WholeNumber } from "./journal-list-query";

// A whole second must still be exact after converting it to milliseconds.
const Timestamp = WholeNumber.pipe(
  z.int().max(Math.floor(Number.MAX_SAFE_INTEGER / 1000)),
);

export const CoverageGapListQuerySchema = JournalListQuerySchema.safeExtend({
  from: Timestamp.optional(),
  to: Timestamp.optional(),
});

export type CoverageGapListQuery = z.infer<typeof CoverageGapListQuerySchema>;

export interface CoverageGap {
  fromMs: number;
  toMs: number;
}

export interface RecordedCoverageGap extends CoverageGap {
  id: number;
  reason: "tick_gap" | "restart";
}

export interface CoverageGapListResponse {
  gaps: RecordedCoverageGap[];
  from: number;
  to: number;
  nextBeforeId: number | null;
}
