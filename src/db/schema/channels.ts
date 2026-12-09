import { CHANNEL_TYPES } from "@mono/commerce";
import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog.js";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";

export const CHANNEL_STATUSES = ["active", "paused"] as const;
export const SYNC_STATUSES = ["pending", "synced", "error"] as const;

/** Where orders come from. Every shop gets `own_store` and `mall` at creation. */
export const salesChannels = pgTable(
  "sales_channels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    type: text("type", { enum: CHANNEL_TYPES }).notNull(),
    name: varchar("name", { length: 80 }).notNull(),
    status: text("status", { enum: CHANNEL_STATUSES }).notNull().default("active"),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    /** Units held back from this channel. */
    stockBuffer: integer("stock_buffer").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    unique("sales_channels_shop_type_name").on(t.shopId, t.type, t.name),
    check("sales_channels_type_check", sql.raw(`type in (${inList(CHANNEL_TYPES)})`)),
    check("sales_channels_status_check", sql.raw(`status in (${inList(CHANNEL_STATUSES)})`)),
    check("sales_channels_buffer_check", sql`${t.stockBuffer} >= 0`),
  ]
);

/** Marketplace credentials per shop (OMS, project 5). Empty in project 1. */
export const channelConnections = pgTable("channel_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  shopId: shopId(),
  channelId: uuid("channel_id")
    .notNull()
    .references(() => salesChannels.id, { onDelete: "cascade" }),
  externalShopId: varchar("external_shop_id", { length: 120 }).notNull(),
  credentialsEnc: text("credentials_enc").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Variant ↔ marketplace item mapping (OMS, project 5). */
export const channelListings = pgTable(
  "channel_listings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => salesChannels.id, { onDelete: "cascade" }),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id, { onDelete: "cascade" }),
    externalItemId: varchar("external_item_id", { length: 120 }).notNull(),
    externalSku: varchar("external_sku", { length: 120 }),
    priceOverride: money("price_override"),
    syncStatus: text("sync_status", { enum: SYNC_STATUSES }).notNull().default("pending"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    unique("channel_listings_channel_item").on(t.channelId, t.externalItemId),
    check("channel_listings_sync_check", sql.raw(`sync_status in (${inList(SYNC_STATUSES)})`)),
  ]
);

export type SalesChannelRow = typeof salesChannels.$inferSelect;
export type ChannelListingRow = typeof channelListings.$inferSelect;
