import { AI_OPERATORS, CRAWL_PAGE_KINDS, DEVICE_CLASSES } from "@mono/commerce";
import { z } from "zod";
import { TRAFFIC_SOURCES } from "../../db/schema/index.js";
import { SHOP_TIMEZONES } from "../../lib/local-time.js";

export const ANALYTICS_RANGES = [7, 30, 90] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const analyticsQuerySchema = z.object({
  range: z.enum(["7", "30", "90"]).default("30"),
});

const metric = z.object({ value: z.number(), previous: z.number() });

/** AI crawler hits over the range (`ai_visibility`); zeros and empty arrays when locked. */
export const aiCrawlsSchema = z.object({
  locked: z.boolean(),
  total: z.number(),
  /** Most hits first. */
  by_operator: z.array(z.object({ operator: z.enum(AI_OPERATORS), hits: z.number() })),
  /** Every shop day in the range, oldest first, zero-filled. */
  by_day: z.array(z.object({ day: z.string(), hits: z.number() })),
  /** Most hits first. */
  by_page_kind: z.array(z.object({ page_kind: z.enum(CRAWL_PAGE_KINDS), hits: z.number() })),
});

export const analyticsSchema = z.object({
  range: z.number(),
  timezone: z.enum(SHOP_TIMEZONES),
  /** The plan has `analytics_advanced`: sources, products, 90 days and the CSV. */
  advanced: z.boolean(),
  /** The shop day (`YYYY-MM-DD`, shop zone) of its first storefront event; null before any. */
  tracking_since: z.string().nullable(),
  /** This period, and the same-length period just before it. */
  totals: z.object({
    visitors: metric,
    sessions: metric,
    page_views: metric,
    orders: metric,
    /** Rupiah, from orders paid through the own online store (`orders` likewise). */
    revenue: metric,
    /** Storefront orders paid since tracking began over sessions, capped at 1 (0 without sessions). */
    conversion_rate: metric,
  }),
  /** Distinct sessions reaching each step; `paid` = storefront orders paid since tracking began. */
  funnel: z.object({
    sessions: z.number(),
    product_views: z.number(),
    add_to_cart: z.number(),
    checkout: z.number(),
    paid: z.number(),
  }),
  /** One row per day in the shop's zone, oldest first, zero-filled. */
  daily: z.array(
    z.object({
      date: z.string(),
      visitors: z.number(),
      page_views: z.number(),
      orders: z.number(),
      revenue: z.number(),
    })
  ),
  devices: z.array(z.object({ device: z.enum(DEVICE_CLASSES), visitors: z.number() })),
  /** Null without `advanced`; most visitors first. */
  sources: z
    .array(
      z.object({ source: z.enum(TRAFFIC_SOURCES), visitors: z.number(), sessions: z.number() })
    )
    .nullable(),
  /** Null without `advanced`; the 20 most viewed. */
  products: z
    .array(
      z.object({
        product_id: z.string(),
        name: z.string(),
        views: z.number(),
        add_to_cart: z.number(),
      })
    )
    .nullable(),
  ai_crawls: aiCrawlsSchema,
});

export type Analytics = z.infer<typeof analyticsSchema>;

const adCost = {
  /** Meta spend in rupiah, rounded, over the cost window; null when `cost` is null. */
  spend: z.number().nullable(),
  /** Revenue paid in the cost window over spend, 2 decimals; null without spend or cost. */
  roas: z.number().nullable(),
};

const adCounts = {
  sessions: z.number(),
  add_to_cart: z.number(),
  paid_orders: z.number(),
  /** Rupiah, from own-store orders paid in the range. */
  revenue: z.number(),
};

/** `GET /v1/analytics/ads` (`ads_report`): sales per campaign and ad, best first. */
export const adsReportSchema = z.object({
  range: z.number(),
  timezone: z.enum(SHOP_TIMEZONES),
  /** ISO time of the first order that carried an ad click; null before any. */
  tracking_since: z.string().nullable(),
  /**
   * Meta cost coverage; null when the shop is not allowed, not connected, not IDR or never
   * synced (every `spend` and `roas` is then null). Revenue for ROAS counts only days from
   * `spend_since`.
   */
  cost: z
    .object({
      ad_account_id: z.string(),
      /** `YYYY-MM-DD`: the first day we hold spend for. */
      spend_since: z.string(),
      fetched_at: z.string().nullable(),
      /** The token expired: the last known cost is shown until the seller reconnects. */
      needs_reconnect: z.boolean(),
    })
    .nullable(),
  campaigns: z.array(
    z.object({
      key: z.string(),
      campaign_id: z.string().nullable(),
      name: z.string().nullable(),
      /** The newest raw `utm_source` seen for the campaign. */
      source: z.string().nullable(),
      ...adCounts,
      ...adCost,
      ads_manager_url: z.string().nullable(),
      ads: z.array(
        z.object({
          key: z.string(),
          ad_id: z.string().nullable(),
          name: z.string().nullable(),
          ...adCounts,
          ...adCost,
          ads_manager_url: z.string().nullable(),
        })
      ),
    })
  ),
});

export type AdsReport = z.infer<typeof adsReportSchema>;
