import { FREEZE_REASONS, REFUND_STATUSES } from "@mono/commerce";
import { z } from "zod";
import { consentRecordSchema } from "../shop-consents/schema.js";

export const protectionActionBodySchema = z.object({
  action: z.enum(["graduate", "trial", "freeze", "unfreeze"]),
  note: z.string().trim().min(1).max(500),
});

export const protectionViewSchema = z.object({
  in_trial: z.boolean(),
  trial_graduated_at: z.string().nullable(),
  delivered_count: z.number().int(),
  missed_deadlines_30d: z.number().int(),
  refunds: z.object(
    Object.fromEntries(REFUND_STATUSES.map((s) => [s, z.number().int()])) as Record<
      (typeof REFUND_STATUSES)[number],
      z.ZodNumber
    >
  ),
  /** Biteship refused a booking for the monthly order quota, since when. */
  quota_problem: z.object({ since: z.string() }).nullable(),
  frozen: z.object({ at: z.string(), reason: z.enum(FREEZE_REASONS) }).nullable(),
  /** The refund consent: whether one stands, and every row ever given, newest first. */
  consent: z.object({
    current: z.boolean(),
    latest_version: z.string(),
    history: z.array(consentRecordSchema),
  }),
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

export const refundParamsSchema = z.object({ id: z.uuid() });
export const refundSettleBodySchema = z.object({ note: z.string().trim().min(1).max(500) });

export const operatorRefundSchema = z.object({
  id: z.string(),
  order_number: z.string(),
  amount: z.number().int(),
  status: z.enum(REFUND_STATUSES),
  provider: z.string(),
  failure: z.string().nullable(),
  created_at: z.string(),
  settled_at: z.string().nullable(),
  /** What the operator wrote when marking it refunded outside Omza. */
  settle_note: z.string().nullable(),
});
export const operatorRefundListSchema = z.object({
  items: z.array(operatorRefundSchema),
  total: z.number().int(),
});

export type OperatorRefund = z.infer<typeof operatorRefundSchema>;
export type ProtectionActionBody = z.infer<typeof protectionActionBodySchema>;
export type ProtectionView = z.infer<typeof protectionViewSchema>;
