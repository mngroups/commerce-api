import { z } from "zod";

export const consentBodySchema = z.object({ version: z.string().min(1).max(40) });

/** One consent row as an operator reads it. */
export const consentRecordSchema = z.object({
  version: z.string(),
  accepted_at: z.string(),
  accepted_by_name: z.string(),
  withdrawn_at: z.string().nullable(),
  withdrawn_by_name: z.string().nullable(),
});
export type ConsentRecord = z.infer<typeof consentRecordSchema>;
