import { shopPlanFeatureSchema } from "@mono/commerce";
import { z } from "zod";
import { BILLING_CYCLES, PLAN_CODES, SUBSCRIPTION_STATUSES } from "../../db/schema/index.js";

export const planLimitsSchema = z.object({
  max_products: z.number().nullable(),
  max_staff: z.number().nullable(),
  custom_domain: z.boolean(),
  vouchers: z.boolean(),
  customer_export: z.boolean(),
  custom_logo: z.boolean(),
  themes: z.number().nullable(),
  analytics_advanced: z.boolean().default(false),
  seo_overrides: z.boolean().default(false),
  server_events: z.boolean().default(false),
  catalog_feed: z.boolean().default(false),
  ai_visibility: z.boolean().default(false),
  ads_report: z.boolean().default(false),
  marketplace_channels: z.number().nullable(),
});

/**
 * The seller's own plan (`GET /v1/shop/plan`). Without a subscription the plan is null and the
 * limits are the cheapest plan's (`limits_plan_name`); `limits` is null only when nothing limits.
 */
export const shopPlanSchema = z.object({
  plan: z
    .object({ code: z.enum(PLAN_CODES), name: z.string(), monthly_price: z.number() })
    .nullable(),
  status: z.enum(SUBSCRIPTION_STATUSES).nullable(),
  current_period_end: z.string().nullable(),
  mall_fee_bps: z.number().nullable(),
  limits: planLimitsSchema.nullable(),
  /** The plan the limits come from. */
  limits_plan_name: z.string().nullable(),
  usage: z.object({ products: z.number() }),
  /** Names of the cheapest plans that lift a limit, for "Tersedia di paket …"; null = nothing to unlock. */
  unlocks: z.object({
    more_products: z.string().nullable(),
    custom_domain: z.string().nullable(),
    more_staff: z.string().nullable(),
    vouchers: z.string().nullable(),
    customer_export: z.string().nullable(),
    custom_logo: z.string().nullable(),
  }),
  /** The feature catalog, in catalog order: what the shop has and which plan unlocks the rest. */
  features: z.array(shopPlanFeatureSchema),
  single_shop: z.boolean(),
});

export type ShopPlan = z.infer<typeof shopPlanSchema>;

/** `max: null` = unlimited; `used: null` = not known now (monexa-auth counts the members). */
export const staffUsageSchema = z.object({
  max: z.number().nullable(),
  used: z.number().nullable(),
});
export type StaffUsage = z.infer<typeof staffUsageSchema>;

/** How the panel looks for everyone in the shop; the logo itself is kept by monexa-auth. */
export const shopBrandSchema = z.object({ custom_logo: z.boolean() });
export type ShopBrand = z.infer<typeof shopBrandSchema>;

export const planViewSchema = z.object({
  code: z.enum(PLAN_CODES),
  name: z.string(),
  monthly_price: z.number(),
  setup_price: z.number(),
  mall_fee_bps: z.number(),
  limits: planLimitsSchema,
  active: z.boolean(),
});
export const planListSchema = z.object({ items: z.array(planViewSchema) });

/**
 * `GET /v1/public/plans`: an active plan for the public pricing page. No prices, fees or
 * subscription data; `null` limits mean unlimited.
 */
export const publicPlanSchema = z.object({
  code: z.enum(PLAN_CODES),
  name: z.string(),
  max_products: z.number().nullable(),
  max_staff: z.number().nullable(),
  themes: z.number().nullable(),
  /** One entry per catalog feature, in catalog order. */
  features: z.array(
    z.object({ key: z.string(), label: z.string(), description: z.string(), has: z.boolean() })
  ),
});
export const publicPlanListSchema = z.array(publicPlanSchema);
export type PublicPlan = z.infer<typeof publicPlanSchema>;

export const subscriptionViewSchema = z.object({
  id: z.string(),
  plan_code: z.enum(PLAN_CODES),
  status: z.enum(SUBSCRIPTION_STATUSES),
  current_period_start: z.string(),
  current_period_end: z.string(),
  activated_at: z.string().nullable(),
  /** What this shop pays, whatever the plan's price is now. */
  agreed_monthly_price: z.number(),
  agreed_annual_price: z.number().nullable(),
  agreed_setup_price: z.number(),
  billing_cycle: z.enum(BILLING_CYCLES),
  prepaid_until: z.string().nullable(),
  mall_fee_bps_override: z.number().nullable(),
  effective_mall_fee_bps: z.number(),
  created_by: z.string(),
  created_at: z.string(),
});

const bps = z.number().int().min(0).max(10_000);
const price = z.number().int().min(0);
export const startSubscriptionBodySchema = z.object({
  plan_code: z.enum(PLAN_CODES),
  status: z.enum(["trial", "active"]),
  mall_fee_bps_override: bps.nullable(),
  // Each one left out is the plan's price.
  agreed_monthly_price: price.optional(),
  agreed_annual_price: price.nullable().optional(),
  agreed_setup_price: price.optional(),
});
export const changeSubscriptionBodySchema = z.object({
  status: z.enum(["active", "cancelled"]).optional(),
  mall_fee_bps_override: bps.nullable().optional(),
});
export const shopIdParamsSchema = z.object({ id: z.uuid() });

export type PlanView = z.infer<typeof planViewSchema>;
export type SubscriptionView = z.infer<typeof subscriptionViewSchema>;
export type StartSubscriptionBody = z.infer<typeof startSubscriptionBodySchema>;
export type ChangeSubscriptionBody = z.infer<typeof changeSubscriptionBodySchema>;
