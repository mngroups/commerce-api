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
  },
  (t) => [
    unique("variants_shop_sku").on(t.shopId, t.sku),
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
