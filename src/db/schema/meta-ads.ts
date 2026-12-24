import {
  date,
  index,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, shopId, updatedAt } from "./columns.js";
import { shops } from "./shops.js";

export const META_AD_CONNECTION_STATUSES = ["pending_account", "active", "reconnect"] as const;
export type MetaAdConnectionStatus = (typeof META_AD_CONNECTION_STATUSES)[number];

/**
 * One Meta (Facebook) login per shop, used to read ad spend. The token is sealed with the
 * shop-credentials `SecretBox`; it is never returned or logged.
 */
export const metaAdConnections = pgTable("meta_ad_connections", {
  shopId: uuid("shop_id")
    .primaryKey()
    .references(() => shops.id, { onDelete: "cascade" }),
  status: text("status", { enum: META_AD_CONNECTION_STATUSES }).notNull(),
  tokenSealed: text("token_sealed").notNull(),
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  /** Digits only, without the `act_` prefix. */
  adAccountId: text("ad_account_id"),
  adAccountName: text("ad_account_name"),
  currency: varchar("currency", { length: 3 }),
  timezoneName: text("timezone_name"),
  connectedBy: text("connected_by").notNull(),
  connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
  lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
  lastError: varchar("last_error", { length: 200 }),
  /** First day we hold spend for; ROAS revenue counts only from here. */
  spendSince: date("spend_since", { mode: "string" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Meta spend per ad per day, in the ad account's own currency and local calendar day. */
export const adSpendDaily = pgTable(
  "ad_spend_daily",
  {
    shopId: shopId(),
    adAccountId: text("ad_account_id").notNull(),
    date: date("date", { mode: "string" }).notNull(),
    adId: text("ad_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    adsetId: text("adset_id"),
    adName: text("ad_name"),
    adsetName: text("adset_name"),
    campaignName: text("campaign_name"),
    spend: numeric("spend", { precision: 16, scale: 2, mode: "string" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.shopId, t.adAccountId, t.adId, t.date] }),
    index("ad_spend_daily_shop_date_idx").on(t.shopId, t.date),
  ]
);

export type MetaAdConnectionRow = typeof metaAdConnections.$inferSelect;
export type AdSpendDailyRow = typeof adSpendDaily.$inferSelect;
