import { FREEZE_REASONS } from "@mono/commerce";
import { z } from "zod";

export const protectionActionBodySchema = z.object({
  action: z.enum(["graduate", "trial", "freeze", "unfreeze"]),
  note: z.string().trim().min(1).max(500),
});

export const protectionViewSchema = z.object({
  in_trial: z.boolean(),
  trial_graduated_at: z.string().nullable(),
  delivered_count: z.number().int(),
  frozen: z.object({ at: z.string(), reason: z.enum(FREEZE_REASONS) }).nullable(),
  events: z.array(
    z.object({
      action: z.string(),
      reason: z.string().nullable(),
      note: z.string(),
      actor: z.string(),
      created_at: z.string(),
    })
  ),
});

export type ProtectionActionBody = z.infer<typeof protectionActionBodySchema>;
export type ProtectionView = z.infer<typeof protectionViewSchema>;
