import { char, integer, pgTable, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { buyers } from "./buyers.js";
import { variants } from "./catalog.js";
import { money } from "./columns.js";

/** Not shop-scoped: one cart may hold several shops' items. */
export const carts = pgTable("carts", {
  id: uuid("id").primaryKey().defaultRandom(),
  tokenHash: char("token_hash", { length: 64 }).notNull().unique(),
  buyerId: uuid("buyer_id").references(() => buyers.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const cartItems = pgTable(
  "cart_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    shopId: uuid("shop_id").notNull(),
    variantId: uuid("variant_id")
      .notNull()
      .references(() => variants.id, { onDelete: "cascade" }),
    qty: integer("qty").notNull(),
    /** The price the buyer last saw; checkout refuses when it drifted. */
    seenUnitPrice: money("seen_unit_price").notNull(),
    /** Lines show in the order they were first added. */
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("cart_items_cart_variant").on(t.cartId, t.variantId)]
);

export type CartRow = typeof carts.$inferSelect;
export type CartItemRow = typeof cartItems.$inferSelect;
