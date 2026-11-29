import { z } from "zod";

export const JOURNAL_DEFAULT_WINDOW_SECONDS = 86_400;
export const JOURNAL_LIST_DEFAULT_LIMIT = 50;

export const WholeNumber = z
  .string()
  .regex(/^\d+$/, "expected a whole number")
  .transform(Number)
  .pipe(z.int().nonnegative());
export const PositiveId = WholeNumber.pipe(z.int().positive());
export const PageSize = WholeNumber.pipe(z.int().min(1).max(200));

export const JournalListQuerySchema = z
  .object({
    from: WholeNumber.optional(),
    to: WholeNumber.optional(),
    beforeId: PositiveId.optional(),
    limit: PageSize.optional(),
  })
  .strict()
  .refine(
    ({ from, to }) => from === undefined || to === undefined || from < to,
    { message: "from must be earlier than to", path: ["from"] },
  );
