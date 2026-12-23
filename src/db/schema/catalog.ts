import type { FaqItem } from "@mono/commerce";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { createdAt, inList, money, shopId, updatedAt } from "./columns.js";
import { platformCategories } from "./platform.js";

export const PRODUCT_STATUSES = ["draft", "active", "archived"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];
export const VARIANT_STATUSES = ["active", "removed"] as const;

export const categories = pgTable(
  "categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    slug: varchar("slug", { length: 60 }).notNull(),
    name: varchar("name", { length: 100 }).notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [unique("categories_shop_slug").on(t.shopId, t.slug)]
);

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    slug: varchar("slug", { length: 60 }).notNull(),
    name: varchar("name", { length: 200 }).notNull(),
    description: text("description").notNull().default(""),
    categoryId: uuid("category_id").references(() => categories.id, { onDelete: "set null" }),
    /** Where the product sits on the mall; null keeps it off the mall. */
    platformCategoryId: uuid("platform_category_id").references(() => platformCategories.id, {
      onDelete: "set null",
    }),
    status: text("status", { enum: PRODUCT_STATUSES }).notNull().default("draft"),
    /** The seller's search title and description; null = derived from name and description. */
    seoTitle: varchar("seo_title", { length: 70 }),
    seoDescription: varchar("seo_description", { length: 160 }),
    /** Questions and answers the seller wrote (plans with `ai_visibility`); kept after a downgrade. */
    faq: jsonb("faq").$type<FaqItem[]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("products_shop_slug").on(t.shopId, t.slug),
    check("products_status_check", sql.raw(`status in (${inList(PRODUCT_STATUSES)})`)),
    index("products_shop_updated_idx").on(t.shopId, t.updatedAt.desc()),
    // Mall search. Must stay identical to PRODUCT_TSVECTOR in src/features/mall/search.ts,
    // or Postgres won't use the index.
    index("products_search_idx").using(
      "gin",
      sql`to_tsvector('simple', coalesce(${t.name}, '') || ' ' || coalesce(${t.description}, ''))`
    ),
  ]
);

export const variants = pgTable(
  "variants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sku: varchar("sku", { length: 64 }).notNull(),
    options: jsonb("options").$type<Record<string, string>>().notNull().default({}),
    price: money("price").notNull(),
    compareAtPrice: money("compare_at_price"),
    weightGrams: integer("weight_grams").notNull().default(0),
    trackStock: boolean("track_stock").notNull().default(true),
    /** Cached totals of `stock_movements`; change only through `recordMovement`. */
    onHand: integer("on_hand").notNull().default(0),
    reserved: integer("reserved").notNull().default(0),
    status: text("status", { enum: VARIANT_STATUSES }).notNull().default("active"),
    /** F8 (prepared): scanned at a POS; unique per shop when present. */
    barcode: varchar("barcode", { length: 64 }),
    /** The unit `on_hand`, `reserved` and `price` count in. */
    baseUnit: varchar("base_unit", { length: 16 }).notNull().default("pcs"),
  },
  (t) => [
    unique("variants_shop_sku").on(t.shopId, t.sku),
    uniqueIndex("variants_shop_barcode")
      .on(t.shopId, t.barcode)
      .where(sql`${t.barcode} is not null`),
    check("variants_status_check", sql.raw(`status in (${inList(VARIANT_STATUSES)})`)),
    check("variants_on_hand_check", sql`${t.onHand} >= 0`),
    check("variants_reserved_check", sql`${t.reserved} >= 0 and ${t.reserved} <= ${t.onHand}`),
    check("variants_price_check", sql`${t.price} >= 0`),
    index("variants_product_idx").on(t.productId),
  ]
);

export const productMedia = pgTable(
  "product_media",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    s3Key: text("s3_key").notNull().unique(),
    alt: varchar("alt", { length: 200 }).notNull().default(""),
    position: integer("position").notNull().default(0),
  },
  (t) => [index("product_media_product_idx").on(t.productId, t.position)]
);

export type CategoryRow = typeof categories.$inferSelect;
export type ProductRow = typeof products.$inferSelect;
export type VariantRow = typeof variants.$inferSelect;
export type ProductMediaRow = typeof productMedia.$inferSelect;

export const PRICE_LIST_AUDIENCES = ["all", "business"] as const;

/** F8 (prepared): a pack of the base unit ("dus" = 40 pcs). The base unit itself has no row. */
export const variantUnits = pgTable(
  "variant_units",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id, { onDelete: "cascade" }),
    unit: varchar("unit", { length: 16 }).notNull(),
    /** Base units in one of this unit. */
    factor: integer("factor").notNull(),
    barcode: varchar("barcode", { length: 64 }),
  },
  (t) => [
    unique("variant_units_variant_unit").on(t.variantId, t.unit),
    uniqueIndex("variant_units_shop_barcode")
      .on(t.shopId, t.barcode)
      .where(sql`${t.barcode} is not null`),
    check("variant_units_factor_check", sql`${t.factor} > 1`),
  ]
);

/** F8 (prepared): named price lists. Retail is implicit: it is `variants.price`. */
export const priceLists = pgTable(
  "price_lists",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    code: varchar("code", { length: 32 }).notNull(),
    audience: text("audience", { enum: PRICE_LIST_AUDIENCES }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("price_lists_shop_code").on(t.shopId, t.code),
    check("price_lists_code_check", sql`${t.code} <> 'retail'`),
    check("price_lists_audience_check", sql.raw(`audience in (${inList(PRICE_LIST_AUDIENCES)})`)),
  ]
);

/** F8 (prepared): a price per list, unit and minimum quantity (tiered wholesale). */
export const variantPrices = pgTable(
  "variant_prices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    shopId: shopId(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id, { onDelete: "cascade" }),
    priceListId: uuid("price_list_id")
      .notNull()
      .references(() => priceLists.id, { onDelete: "cascade" }),
    unit: varchar("unit", { length: 16 }).notNull(),
    minQty: integer("min_qty").notNull().default(1),
    price: money("price").notNull(),
  },
  (t) => [
    unique("variant_prices_tier").on(t.variantId, t.priceListId, t.unit, t.minQty),
    check("variant_prices_min_qty_check", sql`${t.minQty} >= 1`),
    check("variant_prices_price_check", sql`${t.price} >= 0`),
  ]
);

export type VariantUnitRow = typeof variantUnits.$inferSelect;
export type PriceListRow = typeof priceLists.$inferSelect;
export type VariantPriceRow = typeof variantPrices.$inferSelect;
