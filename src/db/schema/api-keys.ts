import { sql } from "drizzle-orm";
import { char, check, pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt, inList, shopId } from "./columns.js";

/** What a machine credential may do: Juwal POS sales and goods received (project 9). */
export const SHOP_API_SCOPES = ["orders:create", "stock:receive"] as const;
export type ShopApiScope = (typeof SHOP_API_SCOPES)[number];

/** F9 (prepared): a shop's machine credentials. Only the sha256 of a key is stored. */
export const shopApiKeys = pgTable(
  "shop_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    name: varchar("name", { length: 80 }).notNull(),
    /** The key's first 12 characters, shown so staff can tell keys apart. */
    keyPrefix: char("key_prefix", { length: 12 }).notNull(),
    keyHash: char("key_hash", { length: 64 }).notNull().unique(),
    scopes: text("scopes", { enum: SHOP_API_SCOPES }).array().notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  () => [
    check(
      "shop_api_keys_scopes_check",
      sql.raw(`cardinality(scopes) > 0 and scopes <@ array[${inList(SHOP_API_SCOPES)}]::text[]`)
    ),
  ]
);

export type ShopApiKeyRow = typeof shopApiKeys.$inferSelect;
