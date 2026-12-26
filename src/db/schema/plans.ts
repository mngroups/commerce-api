import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";

export const PLAN_CODES = ["mulai", "tumbuh", "multichannel"] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

/** `setup`: the shop is being prepared. Not billed by the month and off the mall until it opens. */
export const SUBSCRIPTION_STATUSES = ["setup", "trial", "active", "past_due", "cancelled"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];
/** At most one subscription per shop is in one of these. */
export const CURRENT_SUBSCRIPTION_STATUSES = ["setup", "trial", "active", "past_due"] as const;
export type CurrentSubscriptionStatus = (typeof CURRENT_SUBSCRIPTION_STATUSES)[number];

export const BILLING_CYCLES = ["monthly", "annual"] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

/** `null` = unlimited. `marketplace_channels` is enforced once that feature exists. */
export type PlanLimits = {
  max_products: number | null;
  max_staff: number | null;
  custom_domain: boolean;
  vouchers: boolean;
  customer_export: boolean;
  /** The shop's own logo in the seller panel instead of Omza's. */
  custom_logo: boolean;
  themes: number | null;
  /** Analytics sources/UTM, per-product, 90 days and CSV export. Missing reads false. */
  analytics_advanced: boolean;
  /** SEO title and description per product. */
  seo_overrides: boolean;
  /** Meta Conversions API and TikTok Events API. */
  server_events: boolean;
  /** Google Merchant Center and Meta catalog feed. */
  catalog_feed: boolean;
  /** Store info page, product FAQ and the AI crawler report. Missing reads false. */
  ai_visibility: boolean;
  /** The ads report (orders and revenue per ad). Missing reads false. */
  ads_report: boolean;
  marketplace_channels: number | null;
};

/** Platform table (not shop-owned). Prices, fees and limits are data: change rows, not code. */
export const plans = pgTable(
  "plans",
  {
    code: varchar("code", { length: 20, enum: PLAN_CODES }).primaryKey(),
    name: varchar("name", { length: 80 }).notNull(),
    monthlyPrice: money("monthly_price").notNull(),
    /** A year's price; null = not sold by the year. */
    annualPrice: money("annual_price"),
    setupPrice: money("setup_price").notNull(),
    /** The price is a starting price ("mulai Rp…"). */
    priceFrom: boolean("price_from").notNull().default(false),
    setupFrom: boolean("setup_from").notNull().default(false),
    /** The plan the pricing page recommends; one at most. */
    recommended: boolean("recommended").notNull().default(false),
    mallFeeBps: integer("mall_fee_bps").notNull(),
    limits: jsonb("limits").$type<PlanLimits>().notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("plans_fee_check", sql`${t.mallFeeBps} between 0 and 10000`),
    check(
      "plans_price_check",
      sql`${t.monthlyPrice} >= 0 and ${t.setupPrice} >= 0 and (${t.annualPrice} is null or ${t.annualPrice} >= 0)`
    ),
    uniqueIndex("plans_one_recommended").on(t.recommended).where(sql`${t.recommended}`),
  ]
);

/** A shop's plan over time; at most one row is current (setup, trial, active or past_due). */
export const shopSubscriptions = pgTable(
  "shop_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    planCode: varchar("plan_code", { length: 20, enum: PLAN_CODES })
      .notNull()
      .references(() => plans.code),
    status: text("status", { enum: SUBSCRIPTION_STATUSES }).notNull(),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }).notNull(),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }).notNull(),
    /** First time the status became `active`. */
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    /**
     * The prices this shop agreed to, copied from the plan when the subscription starts, so
     * editing a plan never changes what a current client pays. No default: a row without a
     * price must fail, never bill 0.
     */
    agreedMonthlyPrice: money("agreed_monthly_price").notNull(),
    agreedAnnualPrice: money("agreed_annual_price"),
    agreedSetupPrice: money("agreed_setup_price").notNull(),
    billingCycle: text("billing_cycle", { enum: BILLING_CYCLES }).notNull().default("monthly"),
    /** The end of what was paid ahead. */
    prepaidUntil: timestamp("prepaid_until", { withTimezone: true }),
    /**
     * Setup is billed on its own `upfront` invoices, never by the monthly job. False only for
     * subscriptions from before that existed; the default is for them and the API version that
     * still runs while the column is added.
     */
    setupBilledUpfront: boolean("setup_billed_upfront").notNull().default(false),
    /**
     * When the shop was opened (setup → trial, or a start without setup), by whom, and whether
     * setup was unpaid. Null while in setup and on rows from before setup existed.
     */
    openedAt: timestamp("opened_at", { withTimezone: true }),
    openedBy: text("opened_by"),
    openedUnpaid: boolean("opened_unpaid"),
    /** A negotiated mall fee; wins over the plan's rate, 0 included. */
    mallFeeBpsOverride: integer("mall_fee_bps_override"),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      "shop_subscriptions_status_check",
      sql.raw(`status in (${inList(SUBSCRIPTION_STATUSES)})`)
    ),
    check(
      "shop_subscriptions_override_check",
      sql`${t.mallFeeBpsOverride} is null or ${t.mallFeeBpsOverride} between 0 and 10000`
    ),
    check(
      "shop_subscriptions_price_check",
      sql`${t.agreedMonthlyPrice} >= 0 and ${t.agreedSetupPrice} >= 0 and (${t.agreedAnnualPrice} is null or ${t.agreedAnnualPrice} >= 0)`
    ),
    check(
      "shop_subscriptions_cycle_check",
      sql.raw(`billing_cycle in (${inList(BILLING_CYCLES)})`)
    ),
    uniqueIndex("shop_subscriptions_one_current")
      .on(t.shopId)
      .where(sql.raw(`status in (${inList(CURRENT_SUBSCRIPTION_STATUSES)})`)),
    index("shop_subscriptions_shop_created_idx").on(t.shopId, t.createdAt.desc()),
  ]
);

export type PlanRow = typeof plans.$inferSelect;
export type ShopSubscriptionRow = typeof shopSubscriptions.$inferSelect;
