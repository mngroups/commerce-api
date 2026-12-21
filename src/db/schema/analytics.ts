import { DEVICE_CLASSES, STORE_EVENT_TYPES } from "@mono/commerce";
import { sql } from "drizzle-orm";
import { check, index, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { inList, shopId } from "./columns.js";

/** Where a visit came from: `utm_source` first, else the referrer's host. */
export const TRAFFIC_SOURCES = [
  "instagram",
  "facebook",
  "tiktok",
  "google",
  "whatsapp",
  "direct",
  "other",
] as const;
export type TrafficSource = (typeof TRAFFIC_SOURCES)[number];

/**
 * One anonymous storefront event (Omza's own analytics). No IP and no personal data:
 * `visitor_id` is a random first-party id. Kept 90 days (the sweep purges older rows).
 */
export const analyticsEvents = pgTable(
  "analytics_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    type: varchar("type", { length: 20, enum: STORE_EVENT_TYPES }).notNull(),
    visitorId: uuid("visitor_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    path: varchar("path", { length: 300 }).notNull(),
    productId: uuid("product_id"),
    referrerHost: varchar("referrer_host", { length: 200 }),
    utmSource: varchar("utm_source", { length: 100 }),
    utmMedium: varchar("utm_medium", { length: 100 }),
    utmCampaign: varchar("utm_campaign", { length: 100 }),
    source: varchar("source", { length: 20, enum: TRAFFIC_SOURCES }).notNull(),
    device: varchar("device", { length: 10, enum: DEVICE_CLASSES }).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("analytics_events_type_check", sql.raw(`type in (${inList(STORE_EVENT_TYPES)})`)),
    check("analytics_events_source_check", sql.raw(`source in (${inList(TRAFFIC_SOURCES)})`)),
    check("analytics_events_device_check", sql.raw(`device in (${inList(DEVICE_CLASSES)})`)),
    index("analytics_events_shop_occurred_idx").on(t.shopId, t.occurredAt),
    // The purge runs across shops by age.
    index("analytics_events_occurred_idx").on(t.occurredAt),
  ]
);

export type AnalyticsEventRow = typeof analyticsEvents.$inferSelect;
