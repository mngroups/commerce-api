import { z } from "zod";
import { INVOICE_KINDS } from "../../db/schema/billing.js";
import { CURRENT_SUBSCRIPTION_STATUSES } from "../../db/schema/plans.js";
import { SHOP_STATUSES } from "../../db/schema/shops.js";

/**
 * Facts for Monexa Insight, not totals: the reader owns every definition. This schema is the
 * allowlist of what leaves the platform, so never add contacts, bank details, buyers or orders.
 * Changing or removing a field needs a new `schema_version`.
 */
export const platformReportSchema = z.object({
  schema_version: z.literal(1),
  generated_at: z.string(),
  shops: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      status: z.enum(SHOP_STATUSES),
      created_at: z.string(),
      /** The current one; null when there is none. */
      subscription: z
        .object({
          plan_code: z.string(),
          /** `setup`: being prepared, neither paying nor on trial; `period_end` means nothing. */
          status: z.enum(CURRENT_SUBSCRIPTION_STATUSES),
          monthly_price: z.number(),
          period_end: z.string(),
          /** Null = never activated: still a trial, even when `past_due`. */
          activated_at: z.string().nullable(),
        })
        .nullable(),
    })
  ),
  /** May name a shop that is not in `shops`: one in Mode uji whose setup was billed. */
  platform_invoices: z.array(
    z.object({
      id: z.string(),
      shop_id: z.string(),
      number: z.string(),
      period: z.string(),
      /** `monthly` bill, a paid-up-front `addon` purchase, or `upfront`: setup. */
      kind: z.enum(INVOICE_KINDS),
      status: z.enum(["issued", "paid"]),
      total: z.number(),
      issued_at: z.string().nullable(),
      due_at: z.string().nullable(),
      paid_at: z.string().nullable(),
    })
  ),
});

export type PlatformReport = z.infer<typeof platformReportSchema>;
