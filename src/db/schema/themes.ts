import type { ThemeManifest } from "@mono/commerce";
import { integer, jsonb, pgTable, primaryKey, uuid, varchar } from "drizzle-orm/pg-core";
import { createdAt } from "./columns.js";
import { shops } from "./shops.js";

/**
 * Platform table: custom themes as data. Rows never change; the highest version is live, and
 * rolling back means importing the old manifest again. Shops can read it, never write it.
 */
export const themeVersions = pgTable(
  "theme_versions",
  {
    themeId: varchar("theme_id", { length: 40 }).notNull(),
    version: integer("version").notNull(),
    manifest: jsonb("manifest").$type<ThemeManifest>().notNull(),
    createdBy: varchar("created_by", { length: 120 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.themeId, t.version] })]
);

/** Shop-owned (RLS): one row lets one shop use one custom theme. Only the platform grants. */
export const shopThemes = pgTable(
  "shop_themes",
  {
    shopId: uuid("shop_id")
      .notNull()
      .references(() => shops.id),
    themeId: varchar("theme_id", { length: 40 }).notNull(),
    grantedBy: varchar("granted_by", { length: 120 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.shopId, t.themeId] })]
);
