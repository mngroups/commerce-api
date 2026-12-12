import { z } from "zod";
import { PLAN_CODES, SUBSCRIPTION_STATUSES } from "../../db/schema/index.js";

export const planLimitsSchema = z.object({
  max_products: z.number().nullable(),
  max_staff: z.number().nullable(),
  custom_domain: z.boolean(),
  themes: z.number().nullable(),
  marketplace_channels: z.number().nullable(),
});

/** The seller's own plan (`GET /v1/shop/plan`); nulls when the shop has no subscription. */
export const shopPlanSchema = z.object({
  plan: z
    .object({ code: z.enum(PLAN_CODES), name: z.string(), monthly_price: z.number() })
    .nullable(),
  status: z.enum(SUBSCRIPTION_STATUSES).nullable(),
  current_period_end: z.string().nullable(),
  mall_fee_bps: z.number().nullable(),
  limits: planLimitsSchema.nullable(),
  usage: z.object({ products: z.number() }),
  single_shop: z.boolean(),
});

export type ShopPlan = z.infer<typeof shopPlanSchema>;
