import type { StorefrontConfig } from "@mono/commerce";
import { jsonb, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt, updatedAt } from "./columns.js";
import { shops } from "./shops.js";

/** Shop-owned (RLS): one storefront config per shop, a draft and what buyers see. */
export const storefrontConfigs = pgTable("storefront_configs", {
  shopId: uuid("shop_id")
    .primaryKey()
    .references(() => shops.id),
  draft: jsonb("draft").$type<StorefrontConfig>().notNull(),
  published: jsonb("published").$type<StorefrontConfig>(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
  updatedBy: varchar("updated_by", { length: 120 }).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export type StorefrontConfigRow = typeof storefrontConfigs.$inferSelect;
