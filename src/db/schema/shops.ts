import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, text, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt, inList, money, updatedAt } from "./columns.js";

export const SHOP_STATUSES = ["active", "suspended"] as const;
export type ShopStatus = (typeof SHOP_STATUSES)[number];

export type BankTransfer = { bank: string; account_number: string; account_name: string };

/** Not shop-owned: the tenant itself. `id` is the monexa-auth org id. */
export const shops = pgTable(
  "shops",
  {
    id: uuid("id").primaryKey(),
    slug: varchar("slug", { length: 60 }).notNull().unique(),
    name: varchar("name", { length: 120 }).notNull(),
    domain: varchar("domain", { length: 255 }).unique(),
    status: text("status", { enum: SHOP_STATUSES }).notNull().default("active"),
    orderExpiryHours: integer("order_expiry_hours").notNull().default(24),
    bankTransfer: jsonb("bank_transfer").$type<BankTransfer>(),
    flatShippingCost: money("flat_shipping_cost").notNull().default(0),
    storefrontRevalidateUrl: text("storefront_revalidate_url"),
    storefrontRevalidateSecret: text("storefront_revalidate_secret"),
    platformFeeBps: integer("platform_fee_bps").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("shops_status_check", sql.raw(`status in (${inList(SHOP_STATUSES)})`)),
    check("shops_expiry_check", sql`${t.orderExpiryHours} between 1 and 168`),
    check("shops_fee_check", sql`${t.platformFeeBps} between 0 and 10000`),
  ]
);

export type ShopRow = typeof shops.$inferSelect;
