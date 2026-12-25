import { z } from "zod";
import { PLAN_CODES, SUBSCRIPTION_STATUSES } from "../../db/schema/index.js";

const count = z.number().int();

export const platformOverviewSchema = z.object({
  total_shops: count,
  /** Shops by their current subscription; a shop without one is only in `total_shops`. */
  shops_by_plan: z.array(
    z.object({ plan_code: z.enum(PLAN_CODES), status: z.enum(SUBSCRIPTION_STATUSES), count })
  ),
  /** Created in the current Asia/Jakarta month. */
  new_shops_this_month: count,
  /** Trials ending within 7 days, soonest first. */
  trials_ending: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      plan_code: z.enum(PLAN_CODES),
      period_end: z.string(),
    })
  ),
  /** `total` is in rupiah. */
  overdue_invoices: z.object({ count, total: z.number().int() }),
  /** `null` when auth cannot be asked. */
  shops_without_owner: z.array(z.object({ id: z.string(), name: z.string() })).nullable(),
});
export type PlatformOverview = z.infer<typeof platformOverviewSchema>;
