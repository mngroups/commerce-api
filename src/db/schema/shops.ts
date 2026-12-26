import { FREEZE_REASONS, type ShopAddress, type ShopInfo } from "@mono/commerce";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { SHOP_TIMEZONES } from "../../lib/local-time.js";
import { createdAt, inList, money, updatedAt } from "./columns.js";

export const SHOP_STATUSES = ["active", "suspended"] as const;
export type ShopStatus = (typeof SHOP_STATUSES)[number];

/** Why a shop is suspended: the overdue rules closed it, or an operator did (not billed). */
export const SUSPEND_REASONS = ["overdue", "operator"] as const;
export type SuspendReason = (typeof SUSPEND_REASONS)[number];

/** The shop's ad and analytics ids. Absent key = not set. */
export type ShopMarketing = {
  ga4_id?: string | null;
  meta_pixel_id?: string | null;
  tiktok_pixel_id?: string | null;
  google_site_verification?: string | null;
  bing_site_verification?: string | null;
  /** Meta's Test Events code: server events go to the test tab while it is set. */
  meta_test_event_code?: string | null;
};

/** Conversions API tokens, each sealed with the secret box. Absent key = not set. */
export type ShopMarketingSecrets = {
  meta_capi_token?: string;
  tiktok_events_token?: string;
};

/** The last server-event delivery per provider, for the seller. Absent = never tried. */
export type ServerEventStatus = { last_sent_at: string | null; last_error: string | null };
export type ShopServerEvents = { meta?: ServerEventStatus; tiktok?: ServerEventStatus };

export type BankTransfer = { bank: string; account_number: string; account_name: string };

/** Not shop-owned: the tenant itself. `id` is the shop id; `org_id` is the monexa-auth org that owns it. */
export const shops = pgTable(
  "shops",
  {
    id: uuid("id").primaryKey(),
    /** The monexa-auth organization that owns this shop; one org can own many shops. */
    orgId: uuid("org_id").notNull(),
    slug: varchar("slug", { length: 60 }).notNull().unique(),
    name: varchar("name", { length: 120 }).notNull(),
    domain: varchar("domain", { length: 255 }).unique(),
    status: text("status", { enum: SHOP_STATUSES }).notNull().default("active"),
    /** Both set while suspended, both null while active. */
    suspendedReason: text("suspended_reason", { enum: SUSPEND_REASONS }),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    /** The showcase shop: takes no orders, never in the mall. Set by the seed, not by sellers. */
    isDemo: boolean("is_demo").notNull().default(false),
    /**
     * Mode uji: set by operators only. Payment and courier keys must be sandbox/test keys,
     * manual transfer and COD are off, and the shop stays out of the mall, reports and billing.
     */
    isSandbox: boolean("is_sandbox").notNull().default(false),
    /**
     * Null = still in the trial ("masa awal"): a shop created through the platform route.
     * Set once the shop graduates, or at once for a known client.
     */
    trialGraduatedAt: timestamp("trial_graduated_at", { withTimezone: true }),
    /** Set while new orders are frozen; both columns are set or null together. */
    ordersFrozenAt: timestamp("orders_frozen_at", { withTimezone: true }),
    ordersFrozenReason: text("orders_frozen_reason", { enum: FREEZE_REASONS }),
    marketing: jsonb("marketing").$type<ShopMarketing>().notNull().default({}),
    marketingSecrets: jsonb("marketing_secrets")
      .$type<ShopMarketingSecrets>()
      .notNull()
      .default({}),
    serverEvents: jsonb("server_events").$type<ShopServerEvents>().notNull().default({}),
    /** The seller's store info page (plans with `ai_visibility`); kept after a downgrade. */
    shopInfo: jsonb("shop_info").$type<ShopInfo>(),
    /** When the last IndexNow ping went out; throttles the next one. */
    indexnowPingedAt: timestamp("indexnow_pinged_at", { withTimezone: true }),
    orderExpiryHours: integer("order_expiry_hours").notNull().default(24),
    bankTransfer: jsonb("bank_transfer").$type<BankTransfer>(),
    flatShippingCost: money("flat_shipping_cost").notNull().default(0),
    storefrontRevalidateUrl: text("storefront_revalidate_url"),
    storefrontRevalidateSecret: text("storefront_revalidate_secret"),
    /** Retired: read only by the plans backfill; dropped after rollout. */
    platformFeeBps: integer("platform_fee_bps").notNull().default(0),
    /** Where MN sends this shop's monthly invoice (staff emails live in monexa-auth). */
    billingEmail: varchar("billing_email", { length: 254 }),
    /** The shop's calendar (trial end, billing month). Timestamps are stored in UTC. */
    timezone: varchar("timezone", { length: 40, enum: SHOP_TIMEZONES })
      .notNull()
      .default("Asia/Makassar"),
    /** F5 (prepared): set by operators; nearby search comes with project 7. */
    address: jsonb("address").$type<ShopAddress>(),
    lat: numeric("lat", { precision: 9, scale: 6, mode: "number" }),
    lng: numeric("lng", { precision: 9, scale: 6, mode: "number" }),
    /** Kemendagri kode wilayah down to kecamatan, e.g. "51.71.01". */
    regionCode: varchar("region_code", { length: 13 }),
    serviceRadiusM: integer("service_radius_m"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("shops_status_check", sql.raw(`status in (${inList(SHOP_STATUSES)})`)),
    check(
      "shops_suspended_reason_check",
      sql.raw(`suspended_reason is null or suspended_reason in (${inList(SUSPEND_REASONS)})`)
    ),
    check(
      "shops_suspension_check",
      sql`(${t.status} = 'active' and ${t.suspendedReason} is null and ${t.suspendedAt} is null) or (${t.status} = 'suspended' and ${t.suspendedReason} is not null and ${t.suspendedAt} is not null)`
    ),
    check("shops_expiry_check", sql`${t.orderExpiryHours} between 1 and 168`),
    check("shops_timezone_check", sql.raw(`timezone in (${inList(SHOP_TIMEZONES)})`)),
    check("shops_fee_check", sql`${t.platformFeeBps} between 0 and 10000`),
    check(
      "shops_coords_check",
      sql`(${t.lat} is null) = (${t.lng} is null) and coalesce(${t.lat} between -90 and 90 and ${t.lng} between -180 and 180, true)`
    ),
    check(
      "shops_radius_check",
      sql`${t.serviceRadiusM} is null or ${t.serviceRadiusM} between 1 and 100000`
    ),
    check(
      "shops_frozen_reason_check",
      sql.raw(`orders_frozen_reason is null or orders_frozen_reason in (${inList(FREEZE_REASONS)})`)
    ),
    check(
      "shops_frozen_check",
      sql`(${t.ordersFrozenAt} is null) = (${t.ordersFrozenReason} is null)`
    ),
    index("shops_org_id_idx").on(t.orgId),
    index("shops_lat_lng_idx").on(t.lat, t.lng),
  ]
);

export type ShopRow = typeof shops.$inferSelect;
